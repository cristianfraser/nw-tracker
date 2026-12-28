
import { accountBucketKindSlug } from "./accountBucket.js";
import { ccOwedOnFileAtYmd } from "./ccOwedOnFile.js";
import { ccOwedByCurrencyAtYmd, ccOwedRateClp, ccOwedValueClpOrThrowWith } from "./ccOwedWalk.js";
import { addToCcOwed, ccOwedIn, emptyCcOwed, postCloseNativeAdjustment, type CcOwedNative } from "./ccBillingBalances.js";
import { assertCardFrameIsHome, cardBillingCurrency } from "./cards/cardCurrencies.js";
import { cardOwesNothingFrom } from "./cards/cardDebtKnown.js";
import { cardStatementGaps } from "./cards/cardStatementGaps.js";
import { fromMinorIn, roundToCurrency, roundToMinorIn } from "./displayUnits.js";
import { db } from "./db.js";
import { monthKeyFromYmd } from "./calendarMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { billingDetailBaseForAccount, billingDetailCacheForAccount, planScheduleMonthsOfAccount } from "./ccBillingDetailCache.js";
import { buildBillingDetailByMonthWithOwed, ccCupoFrame, type CcCupoFrame } from "./ccBillingViews.js";
import { cardHasBillingLedger } from "./cards/billingLedger.js";
import { ccLedgerMonthEndIso } from "./ccInstallmentLedgerDb.js";
import { addCalendarMonths } from "nw-tracker-contracts";

const selectNativeAnchorDaysBetween = db.prepare(`SELECT DISTINCT as_of_date FROM cc_owed_anchors WHERE account_id = ? AND as_of_date > ? AND as_of_date < ?`).pluck();
const deleteNativeAnchor = db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ? AND as_of_date = ?`);
const selectNativeAnchorsOnDate = db.prepare(
  `SELECT currency, amount FROM cc_owed_anchors WHERE account_id = ? AND as_of_date = ?`
);
const deleteNativeAnchorCurrency = db.prepare(
  `DELETE FROM cc_owed_anchors WHERE account_id = ? AND as_of_date = ? AND currency = ?`
);
const updateNativeAnchor = db.prepare(
  `UPDATE cc_owed_anchors SET amount = ? WHERE account_id = ? AND as_of_date = ? AND currency = ?`
);
const insertNativeAnchor = db.prepare(
  `INSERT INTO cc_owed_anchors (account_id, as_of_date, currency, amount) VALUES (?, ?, ?, ?)`
);

/**
 * Set a card's per-currency anchor on a date: a row in its billing frame currency
 * (`cardBillingCurrency`) always, even at zero, then a row per other currency it owes something in.
 * The rows on file are compared first: a row already stating its amount is left alone, so a write
 * that changes nothing logs nothing (`cc_owed_anchors` is a mark table: every touched row drops
 * the history from its date).
 */
export function writeCcOwedAnchor(accountId: number, asOfDate: string, owed: Readonly<CcOwedNative>): void {
  const frame = cardBillingCurrency(accountId);
  const wanted = new Map<string, number>([[frame, ccOwedIn(owed, frame)]]);
  for (const [c, v] of Object.entries(owed)) {
    if (c !== frame && v !== 0) wanted.set(c, v);
  }
  const onFile = new Map(
    (selectNativeAnchorsOnDate.all(accountId, asOfDate) as { currency: string; amount: number }[]).map((r) => [r.currency, r.amount])
  );
  for (const currency of onFile.keys()) {
    if (!wanted.has(currency)) deleteNativeAnchorCurrency.run(accountId, asOfDate, currency);
  }
  for (const [currency, amount] of wanted) {
    const stored = onFile.get(currency);
    if (stored === amount) continue;
    if (stored === undefined) insertNativeAnchor.run(accountId, asOfDate, currency, amount);
    else updateNativeAnchor.run(amount, accountId, asOfDate, currency);
  }
}

/** The pesos an owed is valued at on its date (the card's value); throws naming the sub-balances with no rate. */
export function ccOwedValueClpOrThrow(accountId: number, asOfDate: string, owed: Readonly<CcOwedNative>): number {
  return ccOwedValueClpOrThrowWith(owed, (c, q) => ccOwedRateClp(c, q, asOfDate), `Account ${accountId} ${asOfDate}`);
}

/**
 * Rewrites each `valuations` row of a card that has a per-currency anchor on its date to the pesos
 * that anchor is worth on that date. Returns the rows whose value changed.
 */
export function revalueCcOwedAnchorValuations(accountId: number): number {
  const rows = db
    .prepare(
      `SELECT as_of_date, currency, amount FROM cc_owed_anchors WHERE account_id = ? ORDER BY as_of_date`
    )
    .all(accountId) as { as_of_date: string; currency: string; amount: number }[];
  const frame = cardBillingCurrency(accountId);
  const byDate = new Map<string, CcOwedNative>();
  for (const r of rows) {
    const o = byDate.get(r.as_of_date) ?? emptyCcOwed(frame);
    addToCcOwed(o, r.currency, r.amount);
    byDate.set(r.as_of_date, o);
  }
  const stored = new Map(
    (
      db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ?`).all(accountId) as {
        as_of_date: string;
        value: number;
      }[]
    ).map((r) => [r.as_of_date, r.value])
  );
  let changed = 0;
  for (const [date, owed] of byDate) {
    const v = ccOwedValueClpOrThrow(accountId, date, owed);
    if (stored.get(date) === v) continue;
    upsertValuationMonth.run({ account_id: accountId, as_of_date: date, value_clp: v });
    changed += 1;
  }
  return changed;
}

// The card's VALUE in pesos at the row's date (`ccOwedValueClpOrThrow`), whatever its billing frame:
// a cache the group charts, the mark triggers and `accountMarkClpAtYmd` read, not a billing figure
// (docs/history/card-billing-frame-plan.md, «The card's `valuations` rows stay one peso row per anchor date»).
const upsertValuationMonth = db.prepare(`
  INSERT INTO valuations (account_id, as_of_date, value, currency)
  VALUES (@account_id, @as_of_date, @value_clp, 'clp')
  ON CONFLICT(account_id, as_of_date) DO UPDATE SET value = excluded.value, currency = excluded.currency
`);

/**
 * Latest billing-detail balance total (open month rolled balance), same as account «Balance total».
 * detail is sorted descending and includes plan-only projected future rows — skip those (their
 * saldo is the remaining-cuotas projection, not the live rolled balance). The +1 cutoff covers
 * the gap right after a cierre when the open month is the next calendar month.
 */
function latestBillingDetailRow(
  detail: ReturnType<typeof billingDetailCacheForAccount>["detail"]
): (typeof detail)[0] | undefined {
  const todayYm = chileCalendarTodayYmd().slice(0, 7);
  const cutoff = addCalendarMonths(todayYm, 1);
  return detail.find((r) => !r.projected && r.billing_month <= cutoff);
}

/**
 * The latest billing balance total as the card's value in pesos (the readers of a card's value
 * with no walk on file). It is a figure in the card's billing frame, so a card whose frame is not
 * pesos throws (`assertCardFrameIsHome`).
 */
export function latestCreditCardBillingBalanceTotalClp(accountId: number): number | null {
  if (!cardHasBillingLedger(accountId)) return null;
  const { detail } = billingDetailCacheForAccount(accountId);
  const row = latestBillingDetailRow(detail);
  if (!row || !Number.isFinite(row.balance_statement)) return null;
  assertCardFrameIsHome(accountId, "latestCreditCardBillingBalanceTotalClp");
  return Math.round(row.balance_statement);
}

/**
 * The latest billing balance total with its row's `as_of_date`, in the card's billing frame
 * (`cardBillingCurrency`, to its coin): the value of a card with no walk on file, native in its
 * frame currency — the reader converts it like any account's native value.
 */
export function latestCreditCardBillingBalanceTotalFrameAndAsOfDate(
  accountId: number
): { value: number; currency: string; as_of_date: string } | null {
  if (!cardHasBillingLedger(accountId)) return null;
  const { detail } = billingDetailCacheForAccount(accountId);
  const row = latestBillingDetailRow(detail);
  if (!row || !Number.isFinite(row.balance_statement)) return null;
  const currency = cardBillingCurrency(accountId);
  return {
    value: roundToCurrency(row.balance_statement, currency),
    currency,
    as_of_date: row.as_of_date,
  };
}

/**
 * Billing-detail balance total as of a calendar date, as the card's value in pesos (a frame figure:
 * a card whose billing frame is not pesos throws, `assertCardFrameIsHome`).
 * Uses the latest `billing_month` <= month(`asOfYmd`) to avoid pulling future-filled months.
 */
export function creditCardBillingBalanceTotalClpAsOf(
  accountId: number,
  asOfYmd: string
): { value_clp: number; as_of_date: string } | null {
  if (!cardHasBillingLedger(accountId)) return null;
  const asOfMonth = monthKeyFromYmd(asOfYmd);
  if (!asOfMonth) return null;
  const { detail } = billingDetailCacheForAccount(accountId);
  if (detail.length === 0) return null;
  const row = detail.find((r) => r.billing_month <= asOfMonth);
  if (!row || !Number.isFinite(row.balance_statement)) return null;
  assertCardFrameIsHome(accountId, "creditCardBillingBalanceTotalClpAsOf");
  return {
    value_clp: Math.round(row.balance_statement),
    as_of_date: row.as_of_date,
  };
}

/**
 * Month-end points in the card's billing frame (`cardBillingCurrency`): **balance total** per
 * billing month (Detalle por mes / summary card), not cupo en cuotas alone. A plan month the
 * detalle has no row for (one after the last statement whose close the bank has not published,
 * once the calendar has moved the open month past it) is valued at its cupo en cuotas by the
 * detalle's own rule (`ccCupoFrame`): the plan remainder after the month, the live figure only for
 * the open facturación — never for the calendar month. Each to the frame's coin.
 */
export function ccLedgerStatementClosingPointsFrame(
  accountId: number
): { as_of_date: string; value: number }[] | null {
  if (!cardHasBillingLedger(accountId)) return null;
  const { payload, detail } = billingDetailCacheForAccount(accountId);
  const ledgerMonths = payload?.months ?? [];
  const balanceByMonth = new Map(detail.map((d) => [d.billing_month, d.balance_statement]));
  const months = [
    ...new Set([
      ...ledgerMonths.map((h) => h.month),
      ...balanceByMonth.keys(),
    ]),
  ].sort((a, b) => a.localeCompare(b));
  if (months.length === 0) return null;
  const billing = cardBillingCurrency(accountId);
  // Built only when a month needs it (rare: every month usually has its detalle row).
  let cupo: CcCupoFrame | null = null;
  const cupoEnCuotas = (ym: string): number =>
    (cupo ??= ccCupoFrame(accountId, payload ? planScheduleMonthsOfAccount(accountId) : [])).cupoEnCuotas(ym);
  return months.map((ym) => ({
    as_of_date: ccLedgerMonthEndIso(ym),
    value: roundToCurrency(balanceByMonth.get(ym) ?? cupoEnCuotas(ym), billing),
  }));
}

/**
 * {@link ccLedgerStatementClosingPointsFrame} per stream: the same months and the same statement
 * frame, each stream's balance in its own currency (`buildBillingDetailByMonthWithOwed`: the native
 * sums the builder accumulates beside the frame figure, every stream of the card, the frame first).
 * A month the detalle has no row for is its cupo en cuotas, each stream's in its currency. The month-end
 * anchors the owed walk starts from.
 */
export function ccLedgerStatementClosingPointsNative(
  accountId: number
): { as_of_date: string; owed: CcOwedNative }[] | null {
  if (!cardHasBillingLedger(accountId)) return null;
  const { payload, detail } = billingDetailCacheForAccount(accountId);
  const scheduleMonths = payload ? planScheduleMonthsOfAccount(accountId) : [];
  const ledgerMonths = payload?.months ?? [];
  const { owedByMonth } = buildBillingDetailByMonthWithOwed(accountId, scheduleMonths);
  const months = [
    ...new Set([...ledgerMonths.map((h) => h.month), ...detail.map((d) => d.billing_month)]),
  ].sort((a, b) => a.localeCompare(b));
  if (months.length === 0) return null;
  let cupo: CcCupoFrame | null = null;
  return months.map((ym) => ({
    as_of_date: ccLedgerMonthEndIso(ym),
    owed:
      owedByMonth.get(ym) ??
      Object.fromEntries(
        [...(cupo ??= ccCupoFrame(accountId, scheduleMonths)).cupoEnCuotasByStream(ym)].map(([currency, p]) => [
          currency,
          roundToCurrency(p.native, currency),
        ])
      ),
  }));
}

/**
 * The month-end dates of {@link ccLedgerStatementClosingPointsFrame} for many CC accounts (the
 * chart grid's card closes): the ledger and detalle months, read from the billing detail's base,
 * which no dollar rate enters.
 */
export function ccLedgerStatementCloseDatesForAccounts(accountIds: readonly number[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const id of accountIds) {
    if (!cardHasBillingLedger(id)) continue;
    const { payload, detail } = billingDetailBaseForAccount(id);
    const months = [
      ...new Set([...(payload?.months ?? []).map((h) => h.month), ...detail.map((d) => d.billing_month)]),
    ].sort((a, b) => a.localeCompare(b));
    if (months.length) out.set(id, months.map(ccLedgerMonthEndIso));
  }
  return out;
}

/** Last day of its own month (the shape every statement-derived anchor is written on). */
function isMonthEndIso(ymd: string): boolean {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(t)) return false;
  return new Date(t + 86_400_000).toISOString().slice(8, 10) === "01";
}

/**
 * Delete the daily "today" stamps that newly-imported evidence contradicts: rows dated from
 * the earliest affected transaction date through yesterday.
 *
 * Those stamps froze the live formula on the day they were written, so a statement or manual
 * contract imported later — carrying transaction dates BEFORE them — leaves them asserting a
 * balance that provably predates the evidence. The owed walk would climb through the new
 * purchases and then snap back down to the stale stamp, and the whole import would land in
 * "today's" delta instead of on the days it happened. A card's balance follows its evidence
 * dates; when the evidence arrived is not part of the model.
 *
 * Month-end rows are kept: they are statement-derived, and this same run recomputes them.
 * Returns the purged dates for the caller's import log.
 */
function purgeContradictedDailyStamps(
  accountId: number,
  fromYmd: string,
  todayYmd: string
): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromYmd) || fromYmd >= todayYmd) return [];
  const rows = db
    .prepare(
      `SELECT as_of_date FROM valuations
       WHERE account_id = ? AND as_of_date >= ? AND as_of_date < ?
       ORDER BY as_of_date`
    )
    .all(accountId, fromYmd, todayYmd) as { as_of_date: string }[];
  const stale = rows.map((r) => r.as_of_date).filter((d) => !isMonthEndIso(d));
  if (stale.length === 0) return [];
  const del = db.prepare(`DELETE FROM valuations WHERE account_id = ? AND as_of_date = ?`);
  for (const d of stale) {
    del.run(accountId, d);
    deleteNativeAnchor.run(accountId, d);
  }
  return stale;
}

const selectAnchorDays = db.prepare(`SELECT DISTINCT as_of_date FROM cc_owed_anchors WHERE account_id = ? ORDER BY as_of_date`).pluck();

/**
 * Deletes the month-end points this module wrote (each has its anchor) that the card's ledger no longer derives: months a
 * plan was thought to go on billing, or a statement to belong to, until a document that arrived later said otherwise.
 * Nothing rewrites them, so they would stay as anchors a card imported in order never has. The day a gap ends has its
 * point whatever the day (`restateAnchorsAfterGaps`), and today's is this run's stamp.
 */
function purgePointsNoLongerDerived(accountId: number, pts: readonly { as_of_date: string }[]): void {
  const derived = new Set([...pts.map((p) => p.as_of_date), ...cardStatementGaps(accountId).map((g) => g.known_from), chileCalendarTodayYmd()]);
  for (const day of selectAnchorDays.all(accountId) as string[]) {
    if (derived.has(day) || !isMonthEndIso(day)) continue;
    for (const table of ["valuations", "cc_owed_anchors"]) db.prepare(`DELETE FROM ${table} WHERE account_id = ? AND as_of_date = ?`).run(accountId, day);
  }
}

/** Deletes the daily stamps from `fromYmd` on after the card's last month-end point, unless none owes anything. */
function purgePointsPastLedgerEnd(accountId: number, fromYmd: string, lastPointYmd: string): void {
  const past = `as_of_date > ? AND as_of_date >= ?`;
  const owes = db.prepare(`SELECT 1 FROM cc_owed_anchors WHERE account_id = ? AND ${past} AND amount <> 0`).get(accountId, lastPointYmd, fromYmd);
  if (!owes) return;
  for (const table of ["valuations", "cc_owed_anchors"]) {
    db.prepare(`DELETE FROM ${table} WHERE account_id = ? AND ${past}`).run(accountId, lastPointYmd, fromYmd);
  }
}

/**
 * The first days after a statement gap (`cards/cardStatementGaps.ts`), from the day its next statement starts to the
 * month end that statement is stated at, walked BACK from that month end in the gap's currency: every earlier point was
 * walked from before the gap, or worked out with the missing bill. The first of those days gets a point of its own, so
 * the walk forward starts there. Returns the points written.
 */
function restateAnchorsAfterGaps(accountId: number, pts: readonly { as_of_date: string; owed: CcOwedNative }[]): number {
  const gaps = cardStatementGaps(accountId).filter((g) => g.known_from > g.from_day);
  const starts = gaps.map((g) => g.known_from);
  // Everything is read before the first write, which would have the card's lines read again for each day.
  const owedOn = new Map<string, CcOwedNative>();
  for (const gap of gaps) {
    const end = pts.find((p) => p.as_of_date === ccLedgerMonthEndIso(gap.next_month));
    if (!end) throw new Error(`card account ${accountId}: no month-end point for ${gap.next_month}, the bill after its missing statements`);
    // The first known day of another currency's gap gets a point too, which must state this one's figure.
    const days = new Set([...starts, ...(selectNativeAnchorDaysBetween.all(accountId, gap.known_from, end.as_of_date) as string[])]);
    for (const day of days) {
      if (day < gap.known_from || day >= end.as_of_date) continue;
      const since = postCloseNativeAdjustment(accountId, day, end.as_of_date, { includeInstallmentPurchases: true });
      const owed = owedOn.get(day) ?? { ...ccOwedOnFileAtYmd(accountId, day, { strictlyBefore: false })?.owed };
      owed[gap.currency] = fromMinorIn(
        roundToMinorIn(ccOwedIn(end.owed, gap.currency), gap.currency) - roundToMinorIn(ccOwedIn(since, gap.currency), gap.currency),
        gap.currency
      );
      owedOn.set(day, owed);
    }
  }
  for (const [day, owed] of owedOn) {
    writeCcOwedAnchor(accountId, day, owed);
    upsertValuationMonth.run({ account_id: accountId, as_of_date: day, value_clp: ccOwedValueClpOrThrow(accountId, day, owed) });
  }
  return owedOn.size;
}

/**
 * Persists month-end `valuations` aligned with credit-card **balance total** (not cupo-only).
 * Run after ledger + billing recompute so dashboard / charts match account detail.
 *
 * `affectedEvidenceFromYmd`: earliest transaction date this write's evidence touched (new
 * statement lines, installment contracts, header payments, or the dates of removed ones).
 * Pass it from any caller that ADDED or REMOVED dated evidence so the stamps it contradicts
 * are purged (see {@link purgeContradictedDailyStamps}); pure recomputes omit it.
 */
export function upsertCreditCardValuationsFromLedger(
  accountId: number,
  opts?: { affectedEvidenceFromYmd?: string | null }
): number {
  // This runs after CC writes — drop the cached detail first so the points below (and every
  // later read) reflect the new ledger/statement state instead of a pre-write cache entry.
  const row = db
    .prepare(
      `SELECT g.slug AS bucket_slug FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`
    )
    .get(accountId) as { bucket_slug: string } | undefined;
  if (!row || accountBucketKindSlug(row.bucket_slug) !== "credit_card") return 0;
  // Before the points check: dropping stamps the new evidence contradicts is about removing
  // wrong data, so it must happen even when this run has no month-end points to write.
  if (opts?.affectedEvidenceFromYmd) {
    purgeContradictedDailyStamps(accountId, opts.affectedEvidenceFromYmd, chileCalendarTodayYmd());
  }
  const pts = ccLedgerStatementClosingPointsNative(accountId);
  if (!pts || pts.length === 0) return 0;
  purgePointsNoLongerDerived(accountId, pts);
  if (opts?.affectedEvidenceFromYmd) purgePointsPastLedgerEnd(accountId, opts.affectedEvidenceFromYmd, pts.at(-1)!.as_of_date);
  // The anchors are per currency (`cc_owed_anchors`); `valuations` keeps the pesos they are worth
  // on their date, for the readers of stored values (group charts, the liabilities overview).
  let n = 0;
  for (const p of pts) {
    writeCcOwedAnchor(accountId, p.as_of_date, p.owed);
    upsertValuationMonth.run({
      account_id: accountId,
      as_of_date: p.as_of_date,
      value_clp: ccOwedValueClpOrThrow(accountId, p.as_of_date, p.owed),
    });
    n += 1;
  }
  n += restateAnchorsAfterGaps(accountId, pts);
  // Today's stamp is the WALKED balance (anchor + evidence dated after it), the same frame the
  // series uses for every other day — see `ccOwedWalk.ts`. Stamping the live billing formula
  // here instead made tomorrow's anchor a different frame from the walk that leads into it, so
  // the gap surfaced as a phantom move on a day with no transactions. With no anchor before today
  // to walk from (a card whose first month-end is today or later) nothing is stamped: today's
  // value is then read live (`latestCreditCardDisplayedBalance`), never written as an anchor
  // every later walk would start from.
  const today = chileCalendarTodayYmd();
  // Nor for a card known to owe nothing: its zero is the payment's or the person's word, which no anchor may outlive.
  const walkedToday = cardOwesNothingFrom(accountId) == null ? ccOwedByCurrencyAtYmd(accountId, today, { strictlyBefore: true }) : null;
  if (walkedToday) {
    writeCcOwedAnchor(accountId, today, walkedToday.owed);
    upsertValuationMonth.run({
      account_id: accountId,
      as_of_date: today,
      value_clp: ccOwedValueClpOrThrow(accountId, today, walkedToday.owed),
    });
    n += 1;
  }
  // The pesos of every other anchor (earlier daily stamps) at its own date's rate: a stamp written
  // during a live day carries that moment's rate until the day's close is on file.
  revalueCcOwedAnchorValuations(accountId);
  return n;
}
