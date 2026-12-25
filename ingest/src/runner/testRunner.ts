import type { StepResult } from "../stepResult.js";
import { skipLine, type StepRunner } from "./steps.js";

/**
 * A runner that executes nothing: records each ingest command («script args»), plays the given
 * step results (keyed by script, or by «server-task <task>»; a list is one result per run of it, the
 * last one repeated) and failures.
 */
export function fakeRunner(results: Record<string, StepResult | readonly StepResult[]> = {}, failing: string[] = [], codes: Record<string, number> = {}) {
  const calls: string[] = [];
  const notes: string[] = [];
  const ran = new Map<string, number>();
  const resultOf = (key: string): StepResult => {
    const played = results[key] ?? {};
    if (!Array.isArray(played)) return played as StepResult;
    const n = ran.get(key) ?? 0;
    ran.set(key, n + 1);
    return (played as readonly StepResult[])[Math.min(n, played.length - 1)] ?? {};
  };
  const x: StepRunner = {
    steps: [],
    note: (m) => void notes.push(m),
    skip: (label, reason) => void notes.push(skipLine(label, reason)),
    async step(label, command) {
      calls.push([command.script, ...command.args].join(" "));
      const key = command.script === "server-task" ? `server-task ${command.args[0]}` : command.script;
      const code = codes[key] ?? (failing.includes(key) ? 1 : 0);
      const ok = code === 0;
      const record = { label, ok, seconds: 0 };
      x.steps.push(record);
      return { ok, code, timedOut: false, result: resultOf(key), record };
    },
  };
  return { x, calls, notes };
}
