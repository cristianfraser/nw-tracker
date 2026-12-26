import { redactUrlsIn } from "./redactUrl.js";

/**
 * Timestamped stderr logging. Secrets never reach this module; an address can carry the person's own
 * data without anybody meaning it to (a browser driver's error message), so every one is redacted.
 */
/** `[YYYY-MM-DD HH:MM:SS] message` in local time, the run logs' format. */
export function logStamp(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `[${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}]`;
}

/** A step's own line, in the same log as the runner's, so stamped as those are. */
export function log(message: string): void {
  process.stderr.write(`${logStamp()} ${redactUrlsIn(message)}\n`);
}

export function logStep(step: string): void {
  log(`▸ ${step}`);
}
