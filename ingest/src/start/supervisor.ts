/**
 * The process tree of `npm start`: the services started in order, none restarted. One that ends by
 * itself ends the others, and a stop ends each with everything beneath it.
 *
 * A service leads a process group of its own, so the terminal's Ctrl+C reaches only this process,
 * which then stops them in order. A group alone is not the whole tree: the ingest service starts
 * each step in a group of its own, and a step's Chrome leads another (`processTree.ts`). So a stop
 * walks the tree while it is whole and signals every group found in it.
 */
import type { ServiceSpec } from "./startPlan.js";

export type ServiceChild = {
  pid: number;
  /** Called once, when the process has ended. */
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
};

export type SupervisorDeps = {
  /** Start the service as the leader of a new process group. */
  spawn(spec: ServiceSpec): ServiceChild;
  /** Signal a whole process group; a group already gone is not an error. */
  signalGroup(group: number, signal: "SIGTERM" | "SIGKILL"): void;
  /** The other process groups started beneath a service's (its steps, their browsers), read now. */
  descendantGroups(group: number): number[];
  say(line: string): void;
  sleep(ms: number): Promise<void>;
  /** How long a stopped service has to end before its groups are killed. */
  graceMs: number;
};

export type Supervisor = {
  /** Stop every service and what it started; resolves once none is left. */
  stop(): Promise<void>;
  /** Resolves when everything has ended: 0 after a stop that was asked for, 1 when a service ended by itself. */
  done: Promise<number>;
};

const POLL_MS = 100;

export function superviseServices(specs: readonly ServiceSpec[], deps: SupervisorDeps): Supervisor {
  const running = new Map<ServiceSpec, ServiceChild>();
  let stopping: Promise<void> | null = null;
  // Set before the first signal: a child may end while the stop is still being set up.
  let stopAsked = false;
  let exitCode = 0;
  let finish: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => (finish = resolve));

  const stop = (): Promise<void> => {
    stopAsked = true;
    stopping ??= (async () => {
      // The whole tree is read before the first signal: a step's Chrome is reparented once its step dies.
      const groups = [...running.values()].flatMap((child) => [child.pid, ...deps.descendantGroups(child.pid)]);
      for (const group of groups) deps.signalGroup(group, "SIGTERM");
      for (let waited = 0; running.size > 0 && waited < deps.graceMs; waited += POLL_MS) await deps.sleep(POLL_MS);
      if (running.size > 0) deps.say(`Still running after ${Math.round(deps.graceMs / 1000)} s: ${[...running.keys()].map((s) => s.name).join(", ")}. Killing.`);
      // Every group again, the ended services' too: a step or a browser may have outlived its service.
      for (const group of groups) deps.signalGroup(group, "SIGKILL");
      while (running.size > 0) await deps.sleep(POLL_MS);
      finish(exitCode);
    })();
    return stopping;
  };

  for (const spec of specs) {
    const child = deps.spawn(spec);
    running.set(spec, child);
    child.onExit((code, signal) => {
      running.delete(spec);
      if (stopAsked) return;
      exitCode = 1;
      deps.say(`The ${spec.label} stopped by itself (${signal ?? `exit code ${code}`}). Nothing is restarted: stopping the rest. Its log: ${spec.logFile}`);
      void stop();
    });
  }
  return { stop, done };
}
