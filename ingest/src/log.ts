import { redactUrlsIn } from "./redactUrl.js";

/**
 * Timestamped stderr logging. Secrets never reach this module; an address can carry the person's own
 * data without anybody meaning it to (a browser driver's error message), so every one is redacted.
 */
export function log(message: string): void {
  const stamp = new Date().toISOString().slice(11, 19);
  process.stderr.write(`[${stamp}] ${redactUrlsIn(message)}\n`);
}

export function logStep(step: string): void {
  log(`▸ ${step}`);
}
