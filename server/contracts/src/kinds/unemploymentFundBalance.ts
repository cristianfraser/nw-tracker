import { z } from "zod";
import { yearMonthSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/**
 * The unemployment fund's stated balance, as its sucursal virtual's home page shows it — read
 * every night. The server compares it with the app's own value of the account that day and keeps
 * the reading. A small excess of the app over two reads is the commission the fund deducts in units
 * between statements, booked as provisional until the statement states it; any other difference is
 * reported, never acted on (a new contribution the certificate will show, or a problem to look at).
 */
export const unemploymentFundBalanceKind = defineIngestKind({
  kind: "unemployment_fund.balance",
  schema_version: 1,
  description: "The unemployment fund's (AFC) stated balance and last credited month, from its home page.",
  ref: "read",
  payload: z
    .object({
      provider: z.enum(["afc"]),
      read_at: z.iso.datetime({ offset: true }),
      /** Null when the page said the balance is not available right now. */
      balance_pesos: z.number().int().nonnegative().nullable(),
      /** The last contribution month the fund has credited (`fechaUltimaCotizacion`'s month). */
      last_contribution_month: yearMonthSchema.nullable(),
      /** Why the balance is null, in the page's words. */
      unavailable_reason: z.string().max(300).nullable(),
    })
    .strict(),
});

export type UnemploymentFundBalancePayload = z.infer<typeof unemploymentFundBalanceKind.payload>;

/** `details` of an applied `unemployment_fund.balance`. */
export type UnemploymentFundBalanceApplyDetails = {
  account_id: number;
  read_id: number;
  /** The read's verdicts: in cuotas (with a stated balance) and on the credited month (with both months). */
  verdicts: UnemploymentFundVerdict[];
  stated_pesos: number | null;
  /** The app's value of the account on the read's Chile day. */
  app_value_clp: number;
  /** stated − app; null without a stated balance. */
  difference_clp: number | null;
  difference_pct: number | null;
  /** The ledger's latest contribution period, for the feeder's log. */
  ledger_last_contribution_month: string | null;
  /** The commission this read booked ahead of the cartola; null when it booked none. */
  provisional_fee: { movement_id: number; cuotas: number; amount_clp: number } | null;
};

/**
 * One verdict on an AFC read (`unemployment_fund_verdicts`). `cuotas`: stated = the balance's cuotas
 * at the valor cuota, app = the ledger's cuotas without provisional commission, diff = app - stated
 * (0 within the band).
 * `contribution_month`: stated / app = month indices, diff = the AFC's month - the ledger's.
 */
export type UnemploymentFundVerdict = {
  account_id: number;
  check: "cuotas" | "contribution_month";
  stated: number;
  app: number;
  diff: number;
  status: "ok" | "mismatch";
  /** Reads in a row with this difference (0 when ok). */
  streak: number;
  notified: boolean;
  resolved: number;
};
