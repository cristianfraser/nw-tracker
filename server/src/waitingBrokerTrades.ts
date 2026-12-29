/**
 * The trades a broker's documents state and no movement holds yet, as counts by reason and month: what a document
 * replay reports as a problem (`documentReplaySummary.ts`). Read through the app's own `db`, from the rows its imports
 * leave (`brokerUnbookedCash.ts`): `broker_fund_name_trades` holds booked trades, and a question may list some too.
 * The reasons:
 *
 *  - `fund_name:<reason>`: the company's name has no ticker, and why its lookup settled nothing;
 *  - `list_row_not_booked`: the broker's list states it, and its row is held or its list could not be written;
 *  - `portfolio_purchase`: a managed portfolio's purchase, one however many funds it lists;
 *  - `mail_without_amount`: the mail states none, the list holds no such trade of its day, and no clean read of the list is
 *    of a later day (one of the same day may have come before the mail: only days are kept);
 *  - `mail_reason_unclear`: a name's question may be about it, or about another trade of that day (`fundNameReasons`);
 *  - `mail_not_placed`: any other refusal of a mail (a settled ticker nobody could register, a contradicted name, …).
 *    The database keeps no code for these, so they are never counted under a reason above.
 *
 * Not counted, since no row is left of it: a Fintual trade mail without its amount or shares (`incomplete`, in the
 * broker's notice), a trade only Fintual's wallet list states (a comparison with the ledger, `broker_list_compares`), a Racional
 * row that conflicts with the ledger and a Racional list that could not be planned (both fail their step).
 */
import type { WaitingTradeReason } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { FUND_NAME_QUESTION_REASONS, type FundNameQuestionReason } from "nw-tracker-contracts/dto/brokerFundNames";
import { brokerReadCleanSince } from "./brokerReadCoverage.js";
import { unbookedCashRows } from "./brokerUnbookedCash.js";
import { db } from "./db.js";
import { fromMinorIn } from "./displayUnits.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { minorAmountSql } from "./moneySql.js";
import { requireAt } from "./requireAt.js";

/** Trades by reason, then by month (`YYYY-MM`). */
export type WaitingBrokerTrades = Partial<Record<WaitingTradeReason, Record<string, number>>>;

const REASONS: ReadonlyMap<string, FundNameQuestionReason> = new Map(FUND_NAME_QUESTION_REASONS.map((r) => [r, r]));

type AskedTrade = {
  reason: FundNameQuestionReason;
  day: string;
  flow_kind: string;
  units: number | null;
  price: number | null;
  /** A trade of about its day, kind, shares and money is on file, which may be this one. */
  maybe_booked: number;
};
type MailTrade = { day: string; flow_kind: string | null; amount: number | null };

/** The trades a broker's open questions list. */
function askedTrades(broker: string): AskedTrade[] {
  const rows = db
    .prepare(
      `WITH asked AS (
         SELECT q.reason, json_extract(t.value, '$.day') AS day, 'stock_' || json_extract(t.value, '$.kind') AS flow_kind,
                CAST(json_extract(t.value, '$.units') AS REAL) AS units, json_extract(t.value, '$.price') AS price
         FROM broker_fund_name_questions q, json_each(q.trades_json) t WHERE q.broker = @broker
       )
       SELECT reason, day, flow_kind, units, price, EXISTS (
         SELECT 1 FROM movements m WHERE m.flow_kind = asked.flow_kind AND ABS(julianday(m.occurred_on) - julianday(asked.day)) <= @days
           AND ABS(ABS(m.units_delta) - asked.units) < 0.0001
           AND (asked.price IS NULL OR ABS(${minorAmountSql("m.amount_minor", "m.currency")} - asked.units * asked.price) <= asked.units * asked.price * 0.02)
       ) AS maybe_booked FROM asked`
    )
    .all({ broker, days: MATCH_WINDOWS.broker_settlement.daysAfter }) as (Omit<AskedTrade, "reason"> & { reason: string })[];
  return rows.map((r) => {
    const reason = REASONS.get(r.reason);
    if (reason == null) throw new Error(`broker_fund_name_questions: a question of ${broker} has a reason this version does not know`);
    return { ...r, reason };
  });
}

/** Whether a listed trade may be the one a mail left: its day and kind, and its shares at its price make the amount as nearly as the mail parser asks. */
function mayBe(asked: AskedTrade, mail: MailTrade): boolean {
  if (asked.day !== mail.day || asked.flow_kind !== mail.flow_kind) return false;
  if (asked.units == null || asked.price == null || mail.amount == null) return true;
  // One per cent, and the rounding of a share count of four decimals.
  return Math.abs(asked.units * asked.price - mail.amount) <= mail.amount * 0.01 + 0.00005 * asked.price;
}

/**
 * Why each mail's trade waits, as far as the open questions say; a trade none of them may be is left out. The two
 * share no id, so the trades that may be each other are judged together, and theirs is a reason only when they
 * pair up whole or all have the same one.
 */
function fundNameReasons<T extends MailTrade>(broker: string, mails: readonly T[]): Map<T, WaitingTradeReason> {
  const asked = askedTrades(broker);
  const out = new Map<T, WaitingTradeReason>();
  for (const mail of mails) {
    if (out.has(mail)) continue;
    let together: T[] = [mail];
    let theirs = asked.filter((a) => mayBe(a, mail));
    for (let size = 0; size !== together.length + theirs.length; ) {
      size = together.length + theirs.length;
      together = mails.filter((m) => m === mail || theirs.some((a) => mayBe(a, m)));
      theirs = asked.filter((a) => together.some((m) => mayBe(a, m)));
    }
    if (theirs.length === 0) continue;
    const oneReason = new Set(theirs.map((a) => a.reason)).size === 1;
    const certain = !theirs.some((a) => a.maybe_booked === 1) && (theirs.length === together.length || (oneReason && theirs.length > together.length));
    // Of one day: which of them has which reason changes no count.
    together.forEach((m, i) => out.set(m, certain ? `fund_name:${requireAt(theirs, i, "a listed trade").reason}` : "mail_reason_unclear"));
  }
  return out;
}

export function waitingBrokerTrades(): WaitingBrokerTrades {
  const out: WaitingBrokerTrades = {};
  const add = (reason: WaitingTradeReason, day: string) => {
    const months = (out[reason] ??= {});
    months[day.slice(0, 7)] = (months[day.slice(0, 7)] ?? 0) + 1;
  };
  const cash = db.prepare(`SELECT DISTINCT broker, currency FROM broker_unbooked_cash ORDER BY broker, currency`).all() as { broker: string; currency: string }[];
  for (const broker of new Set(cash.map((c) => c.broker))) {
    const rows = cash
      .filter((c) => c.broker === broker)
      .flatMap((c) => unbookedCashRows(broker, c.currency).map((r) => ({ ...r, currency: c.currency, amount: r.minor == null ? null : fromMinorIn(r.minor, c.currency) })));
    const trades = rows.filter((r) => r.flow_kind === "stock_buy" || r.flow_kind === "stock_sell");
    const listed = trades.filter((r) => r.document_kind === "list" || r.also_listed_on != null);
    for (const r of listed) add("list_row_not_booked", r.also_listed_on ?? r.day);
    const mails = trades.filter((r) => !listed.includes(r));
    const unnamed = fundNameReasons(broker, mails);
    const listAlone = listed.filter((r) => r.document_kind === "list");
    for (const r of mails) {
      const fundName = unnamed.get(r);
      if (fundName != null) add(fundName, r.day);
      else if (r.minor != null) add("mail_not_placed", r.day);
      else {
        const inList = listAlone.findIndex((l) => l.day === r.day && l.flow_kind === r.flow_kind && l.currency === r.currency);
        if (inList >= 0) listAlone.splice(inList, 1);
        else if (broker !== "racional" || !brokerReadCleanSince(broker, addDaysIso(r.day, 1))) add("mail_without_amount", r.day);
      }
    }
    // A portfolio's purchase alone leaves money of no kind both ways (`unbookedCashOfMails`).
    const plain = rows.filter((r) => r.document_kind === "mail" && r.flow_kind == null);
    const cameBack = new Set(plain.flatMap((r) => (r.direction === "in" ? [r.document_key] : [])));
    const purchases = new Map(plain.flatMap((r) => (r.direction === "out" && cameBack.has(r.document_key) ? [[r.document_key, r.day] as const] : [])));
    for (const day of purchases.values()) add("portfolio_purchase", day);
  }
  return out;
}
