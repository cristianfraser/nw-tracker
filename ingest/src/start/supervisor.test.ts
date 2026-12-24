import { describe, expect, it } from "vitest";
import type { ServiceSpec } from "./startPlan.js";
import { superviseServices, type ServiceChild } from "./supervisor.js";

const spec = (name: ServiceSpec["name"]): ServiceSpec => ({ name, label: `${name} service`, cwd: "/repo", command: "tsx", args: [], env: {}, logFile: `/repo/cfraser/${name}.log` });

/** Fake processes: nothing is started. A child ends when the test ends it, or on a signal it obeys. */
function fakeMachine(opts: { ignoresTerm?: readonly number[]; descendants?: Record<number, number[]> } = {}) {
  const spawned: string[] = [];
  const signals: string[] = [];
  const said: string[] = [];
  const exits = new Map<number, (code: number | null, signal: NodeJS.Signals | null) => void>();
  let nextPid = 100;
  let slept = 0;
  const end = (pid: number, code: number | null, signal: NodeJS.Signals | null = null): void => {
    const listener = exits.get(pid);
    exits.delete(pid);
    listener?.(code, signal);
  };
  const supervisor = (specs: readonly ServiceSpec[]) =>
    superviseServices(specs, {
      spawn: (s): ServiceChild => {
        const pid = nextPid++;
        spawned.push(s.name);
        return { pid, onExit: (listener) => void exits.set(pid, listener) };
      },
      signalGroup: (group, signal) => {
        signals.push(`${signal} ${group}`);
        if (signal === "SIGKILL" || !(opts.ignoresTerm ?? []).includes(group)) end(group, null, signal);
      },
      descendantGroups: (group) => opts.descendants?.[group] ?? [],
      say: (line) => void said.push(line),
      sleep: async (ms) => void (slept += ms),
      graceMs: 1_000,
    });
  return { supervisor, spawned, signals, said, end, alive: () => [...exits.keys()], slept: () => slept };
}

describe("the process tree of npm start", () => {
  it("starts the services in order and a stop ends each with what it started", async () => {
    const m = fakeMachine({ descendants: { 100: [300, 301] } });
    const s = m.supervisor([spec("ingest"), spec("server")]);
    expect(m.spawned).toEqual(["ingest", "server"]);
    await s.stop();
    // The service's steps and their browser lead groups of their own: each is signalled.
    expect(m.signals.slice(0, 4)).toEqual(["SIGTERM 100", "SIGTERM 300", "SIGTERM 301", "SIGTERM 101"]);
    expect(m.alive()).toEqual([]);
    expect(await s.done).toBe(0);
    expect(m.said).toEqual([]);
  });

  it("a service that ends by itself is not started again: the other is stopped and the exit is a failure", async () => {
    const m = fakeMachine();
    const s = m.supervisor([spec("ingest"), spec("server")]);
    m.end(101, 1);
    expect(await s.done).toBe(1);
    expect(m.spawned).toEqual(["ingest", "server"]);
    expect(m.alive()).toEqual([]);
    expect(m.signals).toContain("SIGTERM 100");
    expect(m.said).toEqual(["The server service stopped by itself (exit code 1). Nothing is restarted: stopping the rest. Its log: /repo/cfraser/server.log"]);
  });

  it("a service that does not end in time is killed, and so is what it started", async () => {
    const m = fakeMachine({ ignoresTerm: [100], descendants: { 100: [300] } });
    const s = m.supervisor([spec("ingest"), spec("server")]);
    await s.stop();
    expect(m.slept()).toBe(1_000);
    expect(m.said).toEqual(["Still running after 1 s: ingest. Killing."]);
    expect(m.signals.filter((x) => x.startsWith("SIGKILL"))).toEqual(["SIGKILL 100", "SIGKILL 300", "SIGKILL 101"]);
    expect(m.alive()).toEqual([]);
    expect(await s.done).toBe(0);
  });

  it("a second stop is the first one", async () => {
    const m = fakeMachine();
    const s = m.supervisor([spec("server")]);
    await Promise.all([s.stop(), s.stop()]);
    expect(m.signals.filter((x) => x.startsWith("SIGTERM"))).toEqual(["SIGTERM 100"]);
  });
});
