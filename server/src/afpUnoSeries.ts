/**
 * `fund_unit_daily` display series of an AFP fund's valor cuota — the official value of each
 * business day on the day it is published (`afpUnoOfficialSync.ts`, `afpDisplayFrame.ts`). One
 * series per (AFP, fund), keyed `afp_<afp>_cuota_<fund>`; every AFP account declares the series
 * it prices with on `accounts.fund_series_key` (`cuotaLedgerAccounts.ts`). The AFP is the
 * Superintendencia's name for it and the fund the code a document prints: neither comes from a list.
 */
import { parsePensionFundCode, pensionManagerSchema } from "nw-tracker-contracts";

/** One fund of one manager: `{ afp: "uno", fund: "A" }`. */
export type AfpFund = { afp: string; fund: string };

/** `afp_<afp>_cuota_<fund>` — `afp` a lowercase slug (`uno`, `santa_maria`), `fund` its code in lowercase. */
export function afpDisplaySeriesKey(afp: string, fund: string): string {
  const a = afp.toLowerCase();
  if (!pensionManagerSchema.safeParse(a).success) throw new Error(`afp display series: invalid AFP slug «${afp}»`);
  const f = parsePensionFundCode(fund.toUpperCase());
  if (f === null) throw new Error(`afp display series: invalid fund «${fund}»`);
  return `afp_${a}_cuota_${f.toLowerCase()}`;
}

/** `afp_uno_cuota_a` → `{ afp: "uno", fund: "A" }`; null for any other key. */
export function parseAfpDisplaySeriesKey(key: string): AfpFund | null {
  const m = /^afp_([a-z_]+)_cuota_([a-z0-9]+)$/.exec(key);
  const fund = m && parsePensionFundCode(m[2]!.toUpperCase());
  return fund ? { afp: m[1]!, fund } : null;
}

/** AFP UNO's fund A: the demo's fund and the one with a chip of its own in the ticker strip. */
export const AFP_UNO_CUOTA_SERIES_KEY = afpDisplaySeriesKey("uno", "A");
