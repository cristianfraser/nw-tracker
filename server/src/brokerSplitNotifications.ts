/**
 * A broker's notice that it split a holder's shares (`broker.notifications` kind `stock_split`:
 * Racional's «SOXX tuvo una división de acciones», mailed before the ex-date's open with the
 * share counts before and after). It records the split (`equitySplits.ts`) — the earliest
 * source of one: Yahoo listed none for SOXX on its ex-date — once the counts check out:
 * - the ratio is after ÷ before, a whole N:1 or 1:N;
 * - the ledger holds, at that broker, exactly the "before" count the day before.
 * A notice that states more shares than the ledger holds waits {@link SPLIT_NOTICE_WAIT_DAYS} days from the day it was
 * first read, for the mails of the earlier purchases: only then is it a conflict.
 * The ex-date is the Chile day the notice was sent. A notice already recorded (from any source,
 * within a week) is a duplicate. The counts of a notice that checked out are kept
 * (`equity_split_notices`): the ledger that later stops agreeing with them is a condition
 * (`splitNoticeCondition.ts`), whichever import or person moved it, and the notice sent again is a duplicate, not a conflict.
 */
import { addDaysIso } from "nw-tracker-contracts";
import type { BrokerNotification, BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { equityTickerForAccount } from "./accountEquityTicker.js";
import { invalidateMarketDataAggregations } from "./cacheRegistry.js";
import { brokerNotificationIsBookable, notificationChileYmd } from "./brokerNotifications.js";
import { equityBrokerHoldings } from "./equityBrokerHoldings.js";
import { equityQuoteCurrency } from "./equityQuote.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { listEquitySplits, recordEquitySplit, splitRatio } from "./equitySplits.js";
import { accountOrNull, type BrokerAdapter } from "./brokerAdapter.js";
import { positionHistoryMissing } from "./brokerAccountsFromMail.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

/** A split within this many days of one on record is the same split (`recordEquitySplit`'s rule). */
const SAME_SPLIT_WINDOW_DAYS = MATCH_WINDOWS.same_split.daysAfter;

/** The mails of a broker arrive in batches of any order when an installation is filled; a week of polls brings them all. */
export const SPLIT_NOTICE_WAIT_DAYS = 7;

/** Whether the earlier trades a notice needs may still arrive: it was first read this recently. */
function earlierTradesMayArrive(messageId: string, apply: boolean): boolean {
  const today = chileCalendarTodayYmd();
  if (apply) db.prepare(`INSERT OR IGNORE INTO equity_split_notices_waiting (message_id, first_read_on) VALUES (?, ?)`).run(messageId, today);
  const first = db.prepare(`SELECT first_read_on FROM equity_split_notices_waiting WHERE message_id = ?`).pluck().get(messageId) as string | undefined;
  return first == null || today <= addDaysIso(first, SPLIT_NOTICE_WAIT_DAYS);
}

/** Share counts print 8 decimals: they agree to this. */
export const SPLIT_NOTICE_UNITS_EPS = 1e-6;
const UNITS_EPS = SPLIT_NOTICE_UNITS_EPS;

/** Keeps what the notice stated of the position, once; a mail sent again says the same. */
function recordSplitNotice(accountId: number, cashAccountId: number, exDate: string, before: number, after: number, messageId: string): void {
  db.prepare(
    `INSERT INTO equity_split_notices (account_id, cash_account_id, ex_date, units_before, units_after, message_id) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, cash_account_id, ex_date) DO NOTHING`
  ).run(accountId, cashAccountId, exDate, before, after, messageId);
}

type NoticeCounts = { units_before: number; units_after: number };

/** What a notice of this split stated when it agreed with the ledger. */
function noticeOnFile(accountId: number, cashAccountId: number, exDate: string): NoticeCounts | undefined {
  return db
    .prepare(`SELECT units_before, units_after FROM equity_split_notices WHERE account_id = ? AND cash_account_id = ? AND ex_date = ?`)
    .get(accountId, cashAccountId, exDate) as NoticeCounts | undefined;
}

function sameCounts(n: NoticeCounts, before: number, after: number): boolean {
  return Math.abs(n.units_before - before) <= UNITS_EPS && Math.abs(n.units_after - after) <= UNITS_EPS;
}

/** A whole N:1 (or 1:N) ratio that turns `before` shares into `after`, else null. */
export function wholeSplitRatio(before: number, after: number): { numerator: number; denominator: number } | null {
  if (!(before > 0) || !(after > 0)) return null;
  if (after > before) {
    const n = Math.round(after / before);
    return n >= 2 && Math.abs(before * n - after) <= UNITS_EPS ? { numerator: n, denominator: 1 } : null;
  }
  const d = Math.round(before / after);
  return d >= 2 && Math.abs(after * d - before) <= UNITS_EPS ? { numerator: 1, denominator: d } : null;
}

function row(n: BrokerNotification, state: string, detail: string, legs: string | null = null): BrokerNotificationPlanRow {
  return {
    occurred_on: notificationChileYmd(n),
    kind: n.kind,
    amount: 0,
    currency: "usd",
    legs,
    units: n.units_after ?? null,
    state,
    detail,
  };
}

/**
 * Plan (and with `apply`, record) every split notice of the adapter's broker. States: `new` (would record),
 * `split_recorded`, `duplicate`, `manual` with a code (waits for earlier trades), `conflict` (the counts disagree with the ledger — nothing
 * recorded; every send says so again until they agree), `manual` (a notice the server cannot read as a whole split).
 */
export function applyBrokerSplitNotifications(
  adapter: BrokerAdapter,
  notifications: readonly BrokerNotification[],
  apply: boolean
): { rows: BrokerNotificationPlanRow[]; conflicts: string[] } {
  const rows: BrokerNotificationPlanRow[] = [];
  const conflicts: string[] = [];
  let recorded = false;
  for (const n of notifications) {
    if (n.kind !== "stock_split") continue;
    if (!brokerNotificationIsBookable(n)) {
      rows.push(row(n, "manual", "the notice states no share counts — record the split by hand"));
      continue;
    }
    const before = Number(n.units);
    const after = Number(n.units_after);
    const ratio = wholeSplitRatio(before, after);
    if (ratio == null) {
      rows.push(row(n, "manual", `${n.units} → ${n.units_after} shares is not a whole split — record it by hand`));
      continue;
    }
    const exDate = notificationChileYmd(n);
    const stock = accountOrNull(() => adapter.equityAccountId(n.ticker!));
    if (stock == null) {
      // Nothing to hold the notice's "before" count to: the shares predate the documents on file.
      const refusal = positionHistoryMissing(adapter.label, n.ticker!, "split");
      rows.push({ ...row(n, "manual", refusal.requires_manual), code: refusal.code });
      continue;
    }
    const ticker = equityTickerForAccount(stock)!;
    const quote = equityQuoteCurrency(ticker);
    if (quote !== "usd" && quote !== "clp") {
      throw new Error(`${ticker} is quoted in ${quote}: ${adapter.label} keeps peso and dollar cash only`);
    }
    const cash = adapter.cashAccountId(quote);
    const legs = `${stock}`;
    const near = listEquitySplits(ticker).find(
      (s) => Math.abs(Date.parse(s.ex_date) - Date.parse(exDate)) <= SAME_SPLIT_WINDOW_DAYS * 86_400_000
    );
    // Once recorded, the ledger's day-before count is the split's own check; held at the broker:
    const dayBefore = addDaysIso(near?.ex_date ?? exDate, -1);
    const held = equityBrokerHoldings(stock, dayBefore, null).find((h) => h.cash_account_id === cash)?.units ?? 0;
    if (Math.abs(held - before) > UNITS_EPS) {
      const msg = `${ticker} split on ${exDate}: the ledger holds ${held} shares at ${adapter.label} on ${dayBefore}, the notice says ${n.units}`;
      const agreed = near == null ? undefined : noticeOnFile(stock, cash, near.ex_date);
      // This very count agreed once: the ledger moved since, which is the condition's to say.
      if (agreed != null && sameCounts(agreed, before, after)) {
        rows.push(row(n, "duplicate", `${msg} — the split is recorded and the two agreed then: the difference is the condition split-notice:`, legs));
        continue;
      }
      if (held < before && agreed == null && earlierTradesMayArrive(n.message_id, apply)) {
        rows.push({ ...row(n, "manual", `${msg}: it waits for the trades from before the split`, legs), code: "position_history_missing" });
        continue;
      }
      conflicts.push(msg);
      rows.push(row(n, "conflict", msg, legs));
      continue;
    }
    if (apply) db.prepare(`DELETE FROM equity_split_notices_waiting WHERE message_id = ?`).run(n.message_id);
    const what = `${ticker} ${ratio.numerator}:${ratio.denominator}, ${n.units} → ${n.units_after} shares`;
    if (near != null) {
      if (Math.abs(splitRatio(near) - ratio.numerator / ratio.denominator) > 1e-9) {
        const msg = `${ticker} split on ${exDate}: recorded ${near.numerator}:${near.denominator} on ${near.ex_date}, the notice says ${ratio.numerator}:${ratio.denominator}`;
        conflicts.push(msg);
        rows.push(row(n, "conflict", msg, legs));
        continue;
      }
      if (!apply) {
        rows.push(row(n, "duplicate", `${what} — recorded on ${near.ex_date} (${near.source})`, legs));
        continue;
      }
    }
    if (!apply) {
      rows.push(row(n, "new", what, legs));
      continue;
    }
    const out = recordEquitySplit({ ticker, ex_date: exDate, ...ratio, source: "broker" });
    recordSplitNotice(stock, cash, out.split.ex_date, before, after, n.message_id);
    const wrote = out.status === "recorded" || out.ledger.some((l) => l.status !== "present");
    recorded ||= wrote;
    rows.push(
      row(
        n,
        out.status === "recorded" ? "split_recorded" : "duplicate",
        out.status === "recorded" ? `${what}; ${out.rescaled.closes} closes re-framed` : `${what} — recorded on ${out.split.ex_date} (${out.split.source})`,
        legs
      )
    );
  }
  if (recorded) invalidateMarketDataAggregations("historical");
  return { rows, conflicts };
}
