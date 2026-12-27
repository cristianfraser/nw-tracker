/** The transfers made from a mirror pair, as the two rows they were (`movement_mirror_merges`). */
import { db } from "./db.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import { minorAmountSql } from "./moneySql.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import type { EligibleLegRow } from "./movementMirrorPairs.js";

type Leg = EligibleLegRow;

/** A foreign row's kind is only its direction, so it proves nothing. */
function statedKind(currency: string, flowKind: string | null): Leg["stated_kind"] {
  if (currency !== HOME_CURRENCY || flowKind == null) return null;
  if (flowKind !== "deposit" && flowKind !== "withdrawal") throw new Error(`a mirror leg kept as ${flowKind}`);
  return flowKind;
}

export type MergedMirrorLegs = {
  transfer: number;
  created_at: string;
  out: Leg;
  in: Leg;
  /** The day each row had, which an undo gives it back. */
  kept_out_day: string;
  kept_in_day: string;
};

/** Which transfers: the ones the app paired by itself, the ones a person confirmed, or one rule's. */
export type MergedMirrorSet = "automatic" | "confirmed" | "named_counterpart" | "term_deposit";

const byRule = (rule: string) => `EXISTS (SELECT 1 FROM automatic_mirror_rules r WHERE r.transfer_movement_id = g.transfer_movement_id AND r.rule = '${rule}')`;
const SET_SQL: Record<MergedMirrorSet, string> = {
  automatic: `g.automatic = 1`,
  confirmed: `g.automatic = 0`,
  named_counterpart: byRule("named_counterpart"),
  term_deposit: byRule("term_deposit"),
};

/** The transfers of `set` made from two movements, as the two rows they were. A card payment's has one row, and is not here. */
export function mergedMirrorLegs(kindSlugFor: (accountId: number) => string | null, set: MergedMirrorSet): MergedMirrorLegs[] {
  const rows = db
    .prepare(
      `SELECT g.transfer_movement_id AS id, g.created_at, m.occurred_on, m.from_account_id, f.name AS from_name, m.to_account_id, t.name AS to_name,
              g.out_movement_id, ${minorAmountSql("g.out_amount_minor", "g.out_currency")} AS out_amount, g.out_currency, g.out_units_delta, g.out_note, g.out_flow_kind, g.out_occurred_on, g.out_listed_description, g.out_listed_document_no,
              g.in_movement_id, ${minorAmountSql("g.in_amount_minor", "g.in_currency")} AS in_amount, g.in_currency, g.in_units_delta, g.in_note, g.in_flow_kind, g.in_occurred_on, g.in_listed_description, g.in_listed_document_no
       FROM movement_mirror_merges g JOIN movements m ON m.id = g.transfer_movement_id
       JOIN accounts f ON f.id = m.from_account_id JOIN accounts t ON t.id = m.to_account_id
       WHERE ${SET_SQL[set]} AND g.in_movement_id IS NOT NULL ORDER BY g.transfer_movement_id`
    )
    .all() as {
    id: number;
    created_at: string;
    occurred_on: string;
    from_account_id: number;
    from_name: string;
    to_account_id: number;
    to_name: string;
    out_movement_id: number;
    out_amount: number;
    out_currency: string;
    out_units_delta: number | null;
    out_note: string | null;
    out_flow_kind: string | null;
    out_occurred_on: string;
    out_listed_description: string | null;
    out_listed_document_no: string | null;
    in_movement_id: number;
    in_amount: number;
    in_currency: string;
    in_units_delta: number | null;
    in_note: string | null;
    in_flow_kind: string | null;
    in_occurred_on: string;
    in_listed_description: string | null;
    in_listed_document_no: string | null;
  }[];
  return rows.map((r) => {
    // The transfer is dated as the leg `movementMirrorConvert.ts` took its day from, which a mail may have moved since.
    const datedByIn = MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(kindSlugFor(r.from_account_id) ?? "");
    const confirmed = db.prepare(`SELECT account_id, bank_description FROM transfer_notice_movements WHERE movement_id = ?`).get(r.id) as
      | { account_id: number; bank_description: string | null }
      | undefined;
    const printed = (listed: string | null, accountId: number) => listed ?? (confirmed?.account_id === accountId ? confirmed.bank_description : null);
    return {
      transfer: r.id,
      created_at: r.created_at,
      kept_out_day: r.out_occurred_on,
      kept_in_day: r.in_occurred_on,
      out: {
        id: r.out_movement_id,
        account_id: r.from_account_id,
        account_name: r.from_name,
        occurred_on: datedByIn ? r.out_occurred_on : r.occurred_on,
        amount: r.out_amount,
        currency: r.out_currency,
        units_delta: r.out_units_delta,
        note: r.out_note,
        stated_kind: statedKind(r.out_currency, r.out_flow_kind),
        transfer: { movement_id: r.id, printed: printed(r.out_listed_description, r.from_account_id), document_no: r.out_listed_document_no || null },
      },
      in: {
        id: r.in_movement_id,
        account_id: r.to_account_id,
        account_name: r.to_name,
        occurred_on: datedByIn ? r.occurred_on : r.in_occurred_on,
        amount: r.in_amount,
        currency: r.in_currency,
        units_delta: r.in_units_delta,
        note: r.in_note,
        stated_kind: statedKind(r.in_currency, r.in_flow_kind),
        transfer: { movement_id: r.id, printed: printed(r.in_listed_description, r.to_account_id), document_no: r.in_listed_document_no || null },
      },
    };
  });
}
