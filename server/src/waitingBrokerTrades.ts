/**
 * The trades a broker's documents state and no movement holds yet, as counts by reason and month: what a document
 * replay reports as a problem (`documentReplaySummary.ts`). Read through the app's own `db`, from the rows its imports
 * leave (`brokerUnbookedCash.ts`): `broker_fund_name_trades` holds booked trades, and a question may list some too.
 * The reasons:
 *
 *  - `fund_name:<reason>`: the company's name has no ticker, and why its lookup settled nothing;
 *  - `list_row_not_booked`: the broker's list states it, and its row is held or its list could not be written;
 *  - `portfolio_purchase`: a managed portfolio's purchase, one however many funds it lists;
 *  - `mail_without_amount`: the mail states none, and no clean read of the list came after it;
 *  - `mail_not_placed`: any other refusal of a mail (a settled ticker nobody could register, a contradicted name, …).
 *    The database keeps no code for these, so they are never counted under a reason above.
 */
import { chileDayOf } from "nw-tracker-contracts";
import { FUND_NAME_QUESTION_REASONS, type FundNameQuestionReason } from "nw-tracker-contracts/dto/brokerFundNames";
import { brokerCleanThrough } from "./brokerReadCoverage.js";
import { unbookedCashRows } from "./brokerUnbookedCash.js";
import { db } from "./db.js";

type WaitingReason = `fund_name:${FundNameQuestionReason}` | "list_row_not_booked" | "portfolio_purchase" | "mail_without_amount" | "mail_not_placed";
/** Trades by reason, then by month (`YYYY-MM`). */
export type WaitingBrokerTrades = Partial<Record<WaitingReason, Record<string, number>>>;

const REASONS: ReadonlyMap<string, FundNameQuestionReason> = new Map(FUND_NAME_QUESTION_REASONS.map((r) => [r, r]));

/** Why the names of a broker's trades have no ticker, by the trade's day and kind. */
function fundNameReasons(broker: string): Map<string, FundNameQuestionReason[]> {
  const rows = db
    .prepare(
      `SELECT q.reason, json_extract(t.value, '$.day') AS day, json_extract(t.value, '$.kind') AS kind
       FROM broker_fund_name_questions q, json_each(q.trades_json) t WHERE q.broker = ? ORDER BY q.name_key, t.key`
    )
    .all(broker) as { reason: string; day: string; kind: string }[];
  const out = new Map<string, FundNameQuestionReason[]>();
  for (const r of rows) {
    const reason = REASONS.get(r.reason);
    if (reason == null) throw new Error(`broker_fund_name_questions: a question of ${broker} has a reason this version does not know`);
    const key = `${r.day} stock_${r.kind}`;
    out.set(key, [...(out.get(key) ?? []), reason]);
  }
  return out;
}

export function waitingBrokerTrades(): WaitingBrokerTrades {
  const out: WaitingBrokerTrades = {};
  const add = (reason: WaitingReason, day: string) => {
    const months = (out[reason] ??= {});
    months[day.slice(0, 7)] = (months[day.slice(0, 7)] ?? 0) + 1;
  };
  const cleanThrough = brokerCleanThrough("racional");
  const listReadCleanOn = cleanThrough == null ? null : chileDayOf(new Date(cleanThrough));
  const cash = db.prepare(`SELECT DISTINCT broker, currency FROM broker_unbooked_cash ORDER BY broker, currency`).all() as { broker: string; currency: string }[];
  for (const broker of new Set(cash.map((c) => c.broker))) {
    const unnamed = fundNameReasons(broker);
    const rows = cash.filter((c) => c.broker === broker).flatMap((c) => unbookedCashRows(broker, c.currency));
    for (const r of rows) {
      if (r.flow_kind !== "stock_buy" && r.flow_kind !== "stock_sell") continue;
      const fundName = r.document_kind === "mail" ? unnamed.get(`${r.day} ${r.flow_kind}`)?.shift() : undefined;
      if (fundName != null) add(`fund_name:${fundName}`, r.day);
      else if (r.document_kind === "list" || r.also_listed_on != null) add("list_row_not_booked", r.also_listed_on ?? r.day);
      else if (r.minor != null) add("mail_not_placed", r.day);
      else if (broker !== "racional" || listReadCleanOn == null || r.day >= listReadCleanOn) add("mail_without_amount", r.day);
    }
    // A portfolio's purchase alone leaves money of no kind both ways (`unbookedCashOfMails`).
    const plain = rows.filter((r) => r.document_kind === "mail" && r.flow_kind == null);
    const cameBack = new Set(plain.flatMap((r) => (r.direction === "in" ? [r.document_key] : [])));
    const purchases = new Map(plain.flatMap((r) => (r.direction === "out" && cameBack.has(r.document_key) ? [[r.document_key, r.day] as const] : [])));
    for (const day of purchases.values()) add("portfolio_purchase", day);
  }
  return out;
}
