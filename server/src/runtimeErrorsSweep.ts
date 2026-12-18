/** The hourly sweeper of server errors (runtimeErrors.ts): its own file, since the scheduler kernel records errors too. */
import { ScheduledJob, nextAlignedMs } from "./schedulerKernel.js";
import { runtimeErrorsRecorded, sweepRuntimeErrors } from "./runtimeErrors.js";

const SWEEP_INTERVAL_MS = 60 * 60_000;

const sweepJob = new ScheduledJob({
  name: "runtime-errors-sweep",
  enabled: runtimeErrorsRecorded,
  next: (nowMs) => nextAlignedMs(nowMs, SWEEP_INTERVAL_MS),
  run: async () => {
    const r = sweepRuntimeErrors();
    if (r.resolved.length > 0 || r.deleted > 0) {
      console.log(`runtime-errors-sweep — resolved ${r.resolved.length}, deleted ${r.deleted} old signature(s)`);
    }
    return r.pending > 0 ? "failed" : "ok";
  },
});

/** Starts the hourly sweeper (not on the demo). */
export function startRuntimeErrorsSweep(): void {
  if (!sweepJob.isEnabled) sweepJob.start();
}
