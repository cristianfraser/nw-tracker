import type { BankName } from "./config.js";

/**
 * Named steps, so a run can be narrowed to just the one being worked on.
 *
 * Every request costs reputation with these banks, so re-testing a single failing path should not
 * re-fetch everything that already works.
 */
export const STEP_NAMES: Record<BankName, readonly string[]> = {
  // The monthly cartola PDF and the statement PDF both come from Gmail (`fetch:santander-docs`);
  // the web session reads the daily movements and the facturación JSON (`card-statements`), and
  // downloads only the cartolas mail did not bring (`checking-cartolas`, `checking-usd-cartolas`).
  // `tax-certificates` downloads the yearly deposit certificate.
  // `checking-usd-movements` reads the dollar account's transactions call.
  santander: ["card-movements", "checking-movements", "checking-usd-movements", "card-statements", "checking-cartolas", "checking-usd-cartolas", "term-deposits", "tax-certificates"],
  racional: ["movements", "positions", "catalog"],
  // Supervised capture only, until the fetcher is built from what it records.
  "afp-uno": ["capture"],
  afc: ["capture"],
  metlife: ["capture"],
  // No web-session steps: the payslips are fetched by `npm run fetch:buk-payslips`.
  buk: [],
} as const;

/** Empty selection means "run everything". */
export function shouldRunStep(only: string[], name: string): boolean {
  return only.length === 0 || only.includes(name);
}

/** Reject unknown step names loudly — a typo would otherwise silently run nothing. */
export function assertValidSteps(bank: BankName, only: string[]): void {
  const valid = STEP_NAMES[bank];
  const unknown = only.filter((name) => !valid.includes(name));
  if (unknown.length > 0) {
    throw new Error(`Unknown step${unknown.length > 1 ? "s" : ""} for ${bank}: ${unknown.join(", ")}. Valid: ${valid.join(", ")}.`);
  }
}
