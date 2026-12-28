/**
 * The facturación module (docs/untangle-plan.md F10): which month a card's money belongs to and
 * when that month closes. One place for the cycle rules:
 *
 * - closes, from the bank's own evidence ({@link closeEvidenceForBillingMonth}: statement → feed
 *   SALDO INICIAL → announced next period → estimate), and the cycle bounds they give
 *   ({@link nextPeriodStartIsoForBillingMonth});
 * - the month's state: closed by a statement ({@link pdfClosedBillingMonthsForAccount}),
 *   provisionally closed ({@link provisionallyClosedBillingMonthsForAccount}), open
 *   ({@link targetBillingMonthForManualImports}), projected beyond;
 * - purchase → month ({@link billingMonthContainingPurchase}), statement → month
 *   (`cards/statementMonth.ts`), the config cycle as bucket identity
 *   ({@link statementCloseDdMmYyyyForBillingMonth}).
 *
 * Pay-by derivation is `ccInstallmentPayBy.ts` (`derivedPayByIso`, by the issuer's rule) and
 * first-cuota timing `ccCuotaPurchaseKinds.ts` (by the issuer's data) — both data-driven.
 * The feed-close writer and the statement cross-check stay in `ccBillingCloses.ts`.
 */
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { minorAmountSql } from "../moneySql.js";
import { ccIssuerSlugForMasterAccount } from "../ccIssuerForAccount.js";
import { ccIssuerBySlug } from "../ccIssuers.js";
import { db } from "../db.js";
import { isListingSourceKind, isStatementSourceKind } from "../ccStatementSourceKind.js";
import { DEFAULT_BILLING_CYCLE_END_DAY, loadCreditCardBillingConfig, type CreditCardBillingConfig } from "./config.js";
import { billingMonthForStatementDate } from "./statementMonth.js";
import { ymCompare } from "../calendarMonth.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { listCcStatementsForAccount, type CcStatementRow } from "../ccStatementsDb.js";
import { addCalendarMonths, ddMmYyyyFromIso, parseDdMmYyToIso } from "nw-tracker-contracts";

// ---------------------------------------------------------------------------------------------
// Closes
// ---------------------------------------------------------------------------------------------

/*
 * When a credit-card facturación closes, from the best evidence the bank has given us.
 *
 * Until 2026-09 a close was known only once its statement PDF (or statement JSON) was imported;
 * before that the open month used the card config's tentative 21-to-20 cycle, off by two to six
 * days on every Santander month. The bank publishes the real close well ahead of the statement,
 * in two places this module reads (migration 185):
 *
 *  - **Announced.** Every current statement prints the following cycle — Santander «PRÓXIMO
 *    PERÍODO DE FACTURACIÓN 25/08/2026 24/09/2026» since June 2026, BCI Lider «Próximo Período
 *    de Facturación 27/08/2026 26/09/2026», and the Santander statement JSON as FechaProxFact —
 *    stored as `cc_statements.next_period_from` / `next_period_to`.
 *  - **Observed.** The Santander unbilled-movements feed always opens with a SALDO INICIAL row
 *    dated at the latest close and valued at that facturación's «Monto total facturado» (one per
 *    currency). The feed importer records it in `cc_feed_billing_closes` the morning after the
 *    close, days before the statement e-mail — which lets the month close provisionally.
 *
 * Precedence for a billing month's close: its imported statement, then the feed observation,
 * then the announcement, then an estimate — the day of the account's latest known close carried
 * into the month (the config cycle only for a card with no close on record). Only the estimate is
 * a guess, and callers that decide a month has closed refuse to act on it.
 *
 * Leaf module: no billing-view imports.
 */
export type CcCloseSource = "statement" | "feed" | "announced" | "estimated";

export type CcCloseEvidence = {
  /** ISO close date — the statement date the bank prints for this facturación. */
  close_iso: string;
  source: CcCloseSource;
};

export type CcFeedBillingClose = {
  id: number;
  account_id: number;
  billing_month: string;
  close_date: string;
  /** What the feed's SALDO INICIAL row states the close billed, per currency (`cc_feed_billing_close_amounts`, migration 321). */
  saldo_inicial: Record<string, number>;
  /** {@link saldo_inicial}'s peso and dollar entries (null when the feed showed none). */
  saldo_inicial_clp: number | null;
  saldo_inicial_usd: number | null;
  first_seen_at: string;
  last_seen_at: string;
  source_file: string | null;
};

function isoFromField(raw: string | null | undefined): string | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return parseDdMmYyToIso(t);
}


// ---------------------------------------------------------------------------------------------
// Observed closes (feed SALDO INICIAL)
// ---------------------------------------------------------------------------------------------

/** The columns of a feed close with its per-currency SALDO INICIAL (alias `c`). */
export const FEED_CLOSE_COLUMNS_SQL = `c.id, c.account_id, c.billing_month, c.close_date,
  (SELECT json_group_object(a.currency, ${minorAmountSql("a.amount_minor", "a.currency")}) FROM cc_feed_billing_close_amounts a WHERE a.close_id = c.id) AS saldo_inicial_json,
  c.first_seen_at, c.last_seen_at, c.source_file`;

type FeedCloseDbRow = Omit<CcFeedBillingClose, "saldo_inicial" | "saldo_inicial_clp" | "saldo_inicial_usd"> & {
  saldo_inicial_json: string | null;
};

/** A feed close row as read with {@link FEED_CLOSE_COLUMNS_SQL}. */
export function feedCloseFromDbRow(r: FeedCloseDbRow): CcFeedBillingClose {
  const { saldo_inicial_json, ...rest } = r;
  // json-ok: SQLite's json_group_object over cc_feed_billing_close_amounts (currency to amount)
  const saldo_inicial = saldo_inicial_json ? (JSON.parse(saldo_inicial_json) as Record<string, number>) : {};
  return {
    ...rest,
    saldo_inicial,
    saldo_inicial_clp: saldo_inicial.clp ?? null,
    saldo_inicial_usd: saldo_inicial.usd ?? null,
  };
}

const selectFeedClose = db.prepare(
  `SELECT ${FEED_CLOSE_COLUMNS_SQL} FROM cc_feed_billing_closes c WHERE c.account_id = ? AND c.billing_month = ?`
);

const selectLatestFeedClose = db.prepare(
  `SELECT ${FEED_CLOSE_COLUMNS_SQL} FROM cc_feed_billing_closes c WHERE c.account_id = ?
   ORDER BY c.close_date DESC LIMIT 1`
);

export function feedBillingCloseForMonth(
  accountId: number,
  billingMonth: string
): CcFeedBillingClose | null {
  const r = selectFeedClose.get(accountId, billingMonth) as FeedCloseDbRow | undefined;
  return r ? feedCloseFromDbRow(r) : null;
}

export function latestFeedBillingClose(accountId: number): CcFeedBillingClose | null {
  const r = selectLatestFeedClose.get(accountId) as FeedCloseDbRow | undefined;
  return r ? feedCloseFromDbRow(r) : null;
}

// ---------------------------------------------------------------------------------------------
// Announced closes (statement «próximo período»)
// ---------------------------------------------------------------------------------------------

/**
 * The close the account's statements announced for `billingMonth` (the month of the printed
 * next-period end). Two statements announcing different closes for the same month is a
 * contradiction and throws; the CLP and USD twins of one facturación announce the same one.
 */
function announcedCloseIsoForBillingMonth(
  accountId: number,
  billingMonth: string,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): string | null {
  let found: { iso: string; from: string } | null = null;
  for (const st of statements) {
    if (!isStatementSourceKind(st.source_kind)) continue;
    const iso = isoFromField(st.next_period_to);
    if (!iso || iso.slice(0, 7) !== billingMonth) continue;
    if (found && found.iso !== iso) {
      throw new Error(
        `Account ${accountId}: statements announce two closes for ${billingMonth} ` +
          `(${found.iso} per ${found.from}, ${iso} per ${st.source_pdf})`
      );
    }
    found = { iso, from: st.source_pdf };
  }
  return found?.iso ?? null;
}

/**
 * Days between a statement's own period end and the first day of the cycle it announces — the
 * issuer's close-day rule. Santander prints the next cycle starting ON the close day (a purchase
 * dated the close day bills next month: 24/09/2026 rows sat in «por facturar» the day after the
 * September close), BCI starts it the day after. Read from the latest statement that prints
 * both; null when none does.
 */
export function closeDayOffsetDays(
  accountId: number,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): number | null {
  let latest: { close: string; offset: number } | null = null;
  for (const st of statements) {
    if (!isStatementSourceKind(st.source_kind)) continue;
    const periodTo = isoFromField(st.period_to);
    const nextFrom = isoFromField(st.next_period_from);
    if (!periodTo || !nextFrom) continue;
    if (!latest || periodTo > latest.close) {
      latest = { close: periodTo, offset: daysBetweenIso(periodTo, nextFrom) };
    }
  }
  return latest?.offset ?? null;
}

// ---------------------------------------------------------------------------------------------
// Close evidence per billing month
// ---------------------------------------------------------------------------------------------

/** A statement's own close: its printed period end, else its statement date. */
export function statementOwnCloseIso(st: CcStatementRow): string | null {
  return isoFromField(st.period_to) ?? isoFromField(st.statement_date);
}

function realStatementCloseIso(
  statements: readonly CcStatementRow[],
  billingMonth: string
): string | null {
  for (const st of statements) {
    if (st.billing_month !== billingMonth || !isStatementSourceKind(st.source_kind)) continue;
    const iso = statementOwnCloseIso(st);
    if (iso) return iso;
  }
  return null;
}

/**
 * The latest close the bank has put on record for this account: an imported statement's own close
 * (either currency), the feed-observed close, or an announced one — every announcement, or only
 * those on or before `announcedThrough` (a future announcement is a date, not yet a close).
 */
export function latestKnownCloseIso(
  accountId: number,
  statements: readonly CcStatementRow[],
  announcedThrough?: string
): string | null {
  let latest = latestFeedBillingClose(accountId)?.close_date ?? null;
  for (const st of statements) {
    if (!isStatementSourceKind(st.source_kind)) continue;
    const announced = isoFromField(st.next_period_to);
    const counted = announced != null && (announcedThrough == null || announced <= announcedThrough);
    for (const iso of [statementOwnCloseIso(st), counted ? announced : null]) {
      if (iso && (latest == null || iso > latest)) latest = iso;
    }
  }
  return latest;
}

/**
 * A month the bank has published nothing for yet: the day of the account's latest known close —
 * a statement's, the feed-observed one or the latest announcement — carried into that month
 * (clamped to its length). Issuers keep a rhythm (BCI Lider the 26th, Santander 23–25) that the
 * config cycle cannot stand in for: the config close keys the open buckets
 * (`statementCloseDdMmYyyyForBillingMonth`) and must stay off the real close days, so it only
 * estimates for a card with no close on record at all.
 */
function estimatedCloseIso(
  accountId: number,
  billingMonth: string,
  statements: readonly CcStatementRow[]
): string {
  const latest = latestKnownCloseIso(accountId, statements);
  if (latest == null) {
    const range = billingPeriodIsoRange(billingMonth, loadCreditCardBillingConfig(accountId));
    return range?.period_to ?? `${billingMonth}-20`;
  }
  const [y, m] = billingMonth.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y!, m!, 0)).getUTCDate();
  const day = Math.min(Number(latest.slice(8, 10)), lastDay);
  return `${billingMonth}-${String(day).padStart(2, "0")}`;
}

/** Best-known close of `billingMonth`: statement → feed observation → announcement → estimate. */
export function closeEvidenceForBillingMonth(
  accountId: number,
  billingMonth: string,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): CcCloseEvidence {
  const fromStatement = realStatementCloseIso(statements, billingMonth);
  if (fromStatement) return { close_iso: fromStatement, source: "statement" };
  const observed = feedBillingCloseForMonth(accountId, billingMonth);
  if (observed) return { close_iso: observed.close_date, source: "feed" };
  const announced = announcedCloseIsoForBillingMonth(accountId, billingMonth, statements);
  if (announced) return { close_iso: announced, source: "announced" };
  return { close_iso: estimatedCloseIso(accountId, billingMonth, statements), source: "estimated" };
}

/**
 * First purchase date that belongs to the facturación AFTER `billingMonth`: the statement's
 * printed next-period start when it has one, else the known close shifted by the issuer's
 * close-day offset — the latest statement that prints it, else the issuer's rule
 * (`CC_ISSUERS[…].close_day_offset_days`). With only an estimated close this is the day after it.
 */
export function nextPeriodStartIsoForBillingMonth(
  accountId: number,
  billingMonth: string,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): { iso: string; source: CcCloseSource } {
  for (const st of statements) {
    if (st.billing_month !== billingMonth || !isStatementSourceKind(st.source_kind)) continue;
    const printed = isoFromField(st.next_period_from);
    if (printed) return { iso: printed, source: "statement" };
  }
  const close = closeEvidenceForBillingMonth(accountId, billingMonth, statements);
  if (close.source === "estimated") return { iso: addDaysIso(close.close_iso, 1), source: "estimated" };
  const offset =
    closeDayOffsetDays(accountId, statements) ??
    ccIssuerBySlug(ccIssuerSlugForMasterAccount(accountId))!.close_day_offset_days;
  return { iso: addDaysIso(close.close_iso, offset), source: close.source };
}

// ---------------------------------------------------------------------------------------------
// The config cycle
// ---------------------------------------------------------------------------------------------

/**
 * Inclusive billing period [from, to] ISO dates for a billing month YYYY-MM, by the config cycle —
 * tentative. It keys the open web-paste buckets (`statementCloseDdMmYyyyForBillingMonth`) and
 * estimates the close of a card with no close on record (`closeEvidenceForBillingMonth`); which
 * facturación a purchase belongs to is `billingMonthContainingPurchase`, from the bank's closes.
 */
export function billingPeriodIsoRange(
  billingMonth: string,
  config: CreditCardBillingConfig
): { period_from: string; period_to: string } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(billingMonth);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (!Number.isFinite(y) || !Number.isFinite(mo) || mo < 1 || mo > 12) return null;
  const startDay = config.billing_cycle_start_day;
  const endDay = config.billing_cycle_end_day ?? DEFAULT_BILLING_CYCLE_END_DAY;
  const prevMo = mo === 1 ? 12 : mo - 1;
  const prevY = mo === 1 ? y - 1 : y;
  const pad = (n: number) => String(n).padStart(2, "0");
  const period_from = `${prevY}-${pad(prevMo)}-${pad(Math.min(startDay, 28))}`;
  const period_to = `${y}-${pad(mo)}-${pad(Math.min(endDay, 28))}`;
  return { period_from, period_to };
}

// ---------------------------------------------------------------------------------------------
// Months: closed, provisional, open; purchase → month
// ---------------------------------------------------------------------------------------------

/**
 * The currencies a facturación of this account waits for before it closes: the issuer's primary
 * (`CC_ISSUERS[…].statement_currencies`, printed every cycle) plus every secondary currency the
 * imported statement stream carries — closing then waits for that twin too, until the bank closes
 * a later facturación ({@link pdfClosedBillingMonthsForAccount}). The requirement follows the
 * imported stream, not the card's nominal facilities: a card with a dormant, never-billed
 * secondary side keeps closing on its primary statement alone until the first secondary one lands.
 */
export function requiredStatementCurrenciesForAccount(accountId: number): Set<string> {
  const { primary, secondary } = ccIssuerBySlug(ccIssuerSlugForMasterAccount(accountId))!.statement_currencies;
  const required = new Set<string>([primary]);
  for (const st of listCcStatementsForAccount(accountId)) {
    if ((secondary as readonly string[]).includes(st.currency) && isStatementSourceKind(st.source_kind)) required.add(st.currency);
  }
  return required;
}

/**
 * Latest facturación month (YYYY-MM) an imported statement closed on this master account (the
 * currency rule of {@link closedBillingMonthsFromStatements}: one twin arriving alone must not
 * advance the open month).
 */
export function lastPdfBillingMonthForAccount(accountId: number): string | null {
  let max: string | null = null;
  for (const bm of pdfClosedBillingMonthsForAccount(accountId)) {
    if (!max || ymCompare(bm, max) > 0) max = bm;
  }
  return max;
}

/** Two or more different statements of one currency whose closes fall in one billing month. */
export type SameMonthStatementConflict = {
  billing_month: string;
  currency: string;
  statements: { id: number; source_pdf: string; close_iso: string }[];
};

/**
 * Facturaciones that two DIFFERENT statements of the same currency claim: the billing month is the
 * calendar month of `period_to` (`billingMonthForCcStatement`), so two closes a few weeks apart in
 * one month (e.g. the 1st and the 31st) land in one row — the facturaciones table loses one and the
 * owed walk reads one statement's balance as the month's. «Different» = a different own close
 * (`statementOwnCloseIso`); several rows with the SAME close are copies of one statement (a second
 * physical copy, the A/B renderings of one PDF), which the parse collection and
 * `statementFacturadoInFrameForBillingMonth` handle, so they are not a conflict here. Listings (open
 * buckets) are not statements and are ignored.
 */
export function sameMonthStatementConflicts(
  statements: readonly CcStatementRow[]
): SameMonthStatementConflict[] {
  const byKey = new Map<string, { bm: string; currency: string; closes: Map<string, CcStatementRow[]> }>();
  for (const st of statements) {
    if (!isStatementSourceKind(st.source_kind)) continue;
    const bm = st.billing_month;
    const closeIso = statementOwnCloseIso(st);
    if (!bm || !closeIso) continue;
    const key = `${bm}|${st.currency}`;
    let slot = byKey.get(key);
    if (!slot) byKey.set(key, (slot = { bm, currency: st.currency, closes: new Map() }));
    const rows = slot.closes.get(closeIso) ?? [];
    rows.push(st);
    slot.closes.set(closeIso, rows);
  }
  const out: SameMonthStatementConflict[] = [];
  for (const { bm, currency, closes } of byKey.values()) {
    if (closes.size < 2) continue;
    out.push({
      billing_month: bm,
      currency,
      statements: [...closes.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .flatMap(([close_iso, rows]) => rows.map((r) => ({ id: r.id, source_pdf: r.source_pdf, close_iso }))),
    });
  }
  return out.sort((a, b) => ymCompare(a.billing_month, b.billing_month) || (a.currency < b.currency ? -1 : 1));
}

/** Human description of {@link sameMonthStatementConflicts}, one clause per facturación. */
export function describeSameMonthStatementConflicts(conflicts: readonly SameMonthStatementConflict[]): string {
  return conflicts
    .map(
      (c) =>
        `${c.billing_month} ${c.currency}: ` +
        c.statements.map((s) => `statement ${s.id} closing ${s.close_iso} («${s.source_pdf}»)`).join(", ")
    )
    .join("; ");
}

/**
 * Throws when two different statements of one currency close in the same billing month
 * ({@link sameMonthStatementConflicts}). The merge import calls it inside its transaction (nothing
 * written); {@link closedBillingMonthsFromStatements} calls it too, so a store that reached this
 * state another way fails on read instead of silently merging the two.
 */
export function assertOneStatementPerFacturacion(
  statements: readonly CcStatementRow[],
  accountLabel: string
): void {
  const conflicts = sameMonthStatementConflicts(statements);
  if (conflicts.length === 0) return;
  throw new Error(
    `${accountLabel}: two different statements of one currency close in the same billing month — ` +
      `${describeSameMonthStatementConflicts(conflicts)}. A facturación is one statement per currency; ` +
      `one of the closes is wrong (period_to misread, or a statement filed on the wrong card).`
  );
}

/**
 * Which billing months a set of statements closes: a month closes when the primary currency's
 * imported statement is in and so is each other required currency's (they are mailed the same
 * day, and one arriving alone must not close the month) — or that twin is proven not coming:
 * once the bank has closed a LATER facturación (`latestBankClose`: a later statement in any
 * currency, a feed-observed close, or an announced close that has passed) a twin still missing
 * was never issued, because the cycle had no activity in that currency, and the month closes on
 * the rest. Without it every secondary-quiet cycle stayed «open» for good — the retired ·2222's
 * peso-only 2025 months, which flagged those months open on the group pages too. The same proof
 * closes a month with no primary statement at all: one whose only statements are in another
 * currency (a dollar statement, or the dollar lines estimated from receipts for a month before the
 * card's first peso statement — ·2222's 2016–17, which read «open» for good) closes once a later
 * close is on record. Never on its own: a lone twin of the newest month waits for its primary.
 */
export function closedBillingMonthsFromStatements(
  statements: readonly CcStatementRow[],
  primary: string,
  required: ReadonlySet<string>,
  latestBankClose: string | null
): Set<string> {
  // One statement per currency per month, or the merge below would keep one close and drop the other.
  if (statements.length > 0) assertOneStatementPerFacturacion(statements, `Account ${statements[0]!.account_id}`);
  const byMonth = new Map<
    string,
    { currencies: Set<string>; primaryCloseIso: string | null; latestCloseIso: string | null }
  >();
  for (const st of statements) {
    if (!isStatementSourceKind(st.source_kind)) continue;
    const bm = st.billing_month;
    if (!bm) continue;
    let month = byMonth.get(bm);
    if (!month) byMonth.set(bm, (month = { currencies: new Set(), primaryCloseIso: null, latestCloseIso: null }));
    month.currencies.add(st.currency);
    const close = statementOwnCloseIso(st);
    if (st.currency === primary) month.primaryCloseIso = close;
    if (close != null && (month.latestCloseIso == null || close > month.latestCloseIso)) month.latestCloseIso = close;
  }
  const closed = new Set<string>();
  for (const [bm, { currencies, primaryCloseIso, latestCloseIso }] of byMonth) {
    // The month's own close: its primary statement's, else the latest of its other statements'.
    const closeIso = currencies.has(primary) ? primaryCloseIso : latestCloseIso;
    const twinsNotComing = closeIso != null && latestBankClose != null && latestBankClose > closeIso;
    if (!currencies.has(primary) && !twinsNotComing) continue;
    let pending = false;
    for (const currency of required) {
      if (!currencies.has(currency) && !twinsNotComing) pending = true;
    }
    if (!pending) closed.add(bm);
  }
  return closed;
}

/** Every facturación month an imported statement closed ({@link closedBillingMonthsFromStatements}). */
export function pdfClosedBillingMonthsForAccount(accountId: number): Set<string> {
  const statements = listCcStatementsForAccount(accountId);
  const required = requiredStatementCurrenciesForAccount(accountId);
  const { primary } = ccIssuerBySlug(ccIssuerSlugForMasterAccount(accountId))!.statement_currencies;
  const latestBankClose =
    required.size > 1
      ? latestKnownCloseIso(accountId, statements, addDaysIso(chileCalendarTodayYmd(), -1))
      : null;
  return closedBillingMonthsFromStatements(statements, primary, required, latestBankClose);
}

/**
 * Latest facturación the BANK has closed: the latest statement-closed month, a later month whose
 * close the card feed observed (SALDO INICIAL — see `ccBillingCloses.ts`), or a later month whose
 * statement-announced close day is over (today after it). This is what
 * moves the open month forward. It is deliberately not what the installment schedule treats as
 * negative evidence (`lastPdfBillingMonthForAccount`): a close without its statement says nothing
 * about which cuotas it billed.
 */
export function lastClosedBillingMonthForAccount(
  accountId: number,
  todayIso: string = chileCalendarTodayYmd()
): string | null {
  const lastPdf = lastPdfBillingMonthForAccount(accountId);
  const observed = latestFeedBillingClose(accountId)?.billing_month ?? null;
  let last =
    observed && (!lastPdf || ymCompare(observed, lastPdf) > 0) ? observed : lastPdf;
  if (!last) return null;
  // Walk forward through closes the bank announced whose close day is over. The close day itself
  // still belongs to the closing facturación (the bank closes at the end of it and rolls its list
  // the night after), even where a close-day purchase already bills next month (Santander). A
  // month whose statement is on file, its other-currency twin still due (so not statement-closed
  // above), is closed from its close day on: the statement is the bank's close, and its lines are
  // not an open cycle's (the previous bill's payment is in its header, not among them).
  // Bounded: an announcement only ever reaches the month after the latest statement.
  const statements = listCcStatementsForAccount(accountId);
  for (let i = 0; i < 3; i++) {
    const candidate = addCalendarMonths(last, 1);
    const close = closeEvidenceForBillingMonth(accountId, candidate, statements);
    if (close.source === "estimated") break;
    if (close.source === "statement" ? todayIso < close.close_iso : todayIso <= close.close_iso) break;
    last = candidate;
  }
  return last;
}

/**
 * A facturación the bank has closed but whose statement is not imported yet — closed by the
 * feed's SALDO INICIAL (billed total known) or by its announced close passing (total still the
 * app's estimate). Line detail is pending either way; the statement supersedes it.
 */
export function isProvisionallyClosedBillingMonth(accountId: number, billingMonth: string): boolean {
  return provisionallyClosedBillingMonthsForAccount(accountId).has(billingMonth);
}

/** Every provisionally closed month: after the latest statement close, up to the bank's latest. */
export function provisionallyClosedBillingMonthsForAccount(accountId: number): Set<string> {
  const out = new Set<string>();
  const lastClosed = lastClosedBillingMonthForAccount(accountId);
  if (!lastClosed) return out;
  const lastPdf = lastPdfBillingMonthForAccount(accountId);
  let bm = lastPdf ? addCalendarMonths(lastPdf, 1) : lastClosed;
  while (ymCompare(bm, lastClosed) <= 0) {
    out.add(bm);
    bm = addCalendarMonths(bm, 1);
  }
  return out;
}

/**
 * Facturación month whose cycle contains a purchase dated `purchaseIso`. A cycle runs from the
 * first day after the previous facturación's close up to (not including) the first day after its
 * own — `nextPeriodStartIsoForBillingMonth`, so statement, feed and announced closes and the
 * issuer's close-day rule all apply (a Santander purchase ON the close day belongs to the next
 * cycle). A month whose close is only estimated ends the day after that estimate.
 *
 * The one rule for which facturación a purchase belongs to: the manual first-cuota guess, the
 * first cuota of a plan made from a feed-typed purchase, the web-paste first-due nudge, the
 * purchase tables' `purchase_billing_month`, the ledger facturado projection and the mortgage UF
 * reminder all read it. The config cycle (21→20) only stands in, through the close estimate, for
 * a card with no close on record. It used to decide on its own for half of those callers, which
 * put a purchase dated between the 20th and the real close (the 24th on ·3333, the 26th on ·6666)
 * a month late. A caller resolving many purchases passes the account's `statements` once.
 */
export function billingMonthContainingPurchase(
  accountId: number,
  purchaseIso: string,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseIso)) {
    throw new Error(`billingMonthContainingPurchase: bad date "${purchaseIso}"`);
  }
  let bm = purchaseIso.slice(0, 7);
  for (let i = 0; i < 4; i++) {
    const cycleStart = nextPeriodStartIsoForBillingMonth(accountId, addCalendarMonths(bm, -1), statements).iso;
    if (purchaseIso < cycleStart) {
      bm = addCalendarMonths(bm, -1);
      continue;
    }
    const nextCycleStart = nextPeriodStartIsoForBillingMonth(accountId, bm, statements).iso;
    if (purchaseIso >= nextCycleStart) {
      bm = addCalendarMonths(bm, 1);
      continue;
    }
    return bm;
  }
  throw new Error(`Account ${accountId}: no billing cycle contains ${purchaseIso} (close evidence overlaps)`);
}

/**
 * Billing month for manual imports (web paste): current open period = month after the last
 * facturación the bank closed (statement or feed-observed), or the current calendar billing
 * month when already past that.
 */
export function targetBillingMonthForManualImports(accountId: number): string {
  const todayIso = chileCalendarTodayYmd();
  const currentBm =
    billingMonthForStatementDate(todayIso) ??
    todayIso.slice(0, 7);
  const lastClosed = lastClosedBillingMonthForAccount(accountId);
  if (!lastClosed) return currentBm;
  const nextAfterClosed = addCalendarMonths(lastClosed, 1);
  return ymCompare(currentBm, nextAfterClosed) >= 0 ? currentBm : nextAfterClosed;
}

/**
 * The facturación a purchase entered now is filed under: its own cycle
 * ({@link billingMonthContainingPurchase}), never earlier than the open facturación (a line pasted
 * late, a hand-entered plan bought long ago). On a Santander close day the open facturación is
 * still the closing one, while a purchase dated that day already bills the next — so this, not the
 * open month, is where a hand paste, a pasted line or a manual plan goes. While the open month's
 * close is only estimated it keeps everything entered: the real close may come later.
 */
export function billingMonthForPurchaseFromOpen(
  accountId: number,
  purchaseIso: string,
  openBillingMonth: string,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): string {
  const own = billingMonthContainingPurchase(accountId, purchaseIso, statements);
  if (ymCompare(own, openBillingMonth) <= 0) return openBillingMonth;
  // An open month whose close is only estimated (its statement has not announced it yet) may
  // close later than the estimate: what is entered stays in it until the bank says otherwise.
  if (closeEvidenceForBillingMonth(accountId, openBillingMonth, statements).source === "estimated") {
    return openBillingMonth;
  }
  return own;
}

/**
 * The facturación a payment the app plants is filed under ({@link billingMonthForPurchaseFromOpen}'s
 * rule), except that one made inside a provisionally closed cycle goes to that cycle, as it would
 * have on its day: it paid the facturación before, and filed under the open month, as a purchase
 * entered late is, it would count as a payment of the provisional one (`ccOwedByCurrency` nets
 * every line filed after the last close), which «Upcoming» reckons by date. So does one of a past cycle that neither it nor
 * a later one has a statement for: entered months late on a card whose statements stopped, it still paid on its day.
 */
export function billingMonthForPlantedPayment(
  accountId: number,
  paidIso: string,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): string {
  const own = billingMonthContainingPurchase(accountId, paidIso, statements);
  if (isProvisionallyClosedBillingMonth(accountId, own)) return own;
  const open = targetBillingMonthForManualImports(accountId);
  const billed = statements.some((st) => st.billing_month != null && !isListingSourceKind(st.source_kind) && ymCompare(st.billing_month, own) >= 0);
  if (!billed && ymCompare(own, open) < 0) return own;
  return billingMonthForPurchaseFromOpen(accountId, paidIso, open, statements);
}

/**
 * The facturación a purchase the app plants (a grocery receipt's) is filed under: its own cycle, also when the open
 * month is already a later one, as it would have been on its day. Filed under the open month instead, it would depend on
 * which statement had come when the receipt did. {@link billingMonthForPurchaseFromOpen} for one after the open month.
 */
export function billingMonthForPlantedPurchase(
  accountId: number,
  purchaseIso: string,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): string {
  const own = billingMonthContainingPurchase(accountId, purchaseIso, statements);
  const open = targetBillingMonthForManualImports(accountId);
  return ymCompare(own, open) <= 0 ? own : billingMonthForPurchaseFromOpen(accountId, purchaseIso, open, statements);
}

/** Card last4 for a credit-card master account (`credit_card_account_config.card_last4` —
 * the card identity; a master without a config row is a data problem). */
export function cardLast4ForCreditCardAccount(accountId: number): string | null {
  const row = db
    .prepare(`SELECT card_last4 FROM credit_card_account_config WHERE account_id = ?`)
    .get(accountId) as { card_last4: string | null } | undefined;
  const fromConfig = String(row?.card_last4 ?? "").trim();
  return fromConfig || null;
}

/** Open facturación month for manually entered ledger purchases (ignores purchase date). */
export function billingMonthForManualLedgerPurchase(accountId: number): string | null {
  const cardLast4 = cardLast4ForCreditCardAccount(accountId);
  if (!cardLast4) return null;
  return targetBillingMonthForManualImports(accountId);
}

/**
 * Billing month for a ledger purchase when projecting facturado.
 * Manual entries → the open facturación, or a later one when the purchase date already bills there
 * ({@link billingMonthForPurchaseFromOpen}); PDF entries → the cycle the purchase date falls in
 * ({@link billingMonthContainingPurchase}).
 */
export function billingMonthForLedgerPurchase(
  accountId: number,
  purchase: { purchase_date: string; source: string },
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): string | null {
  if (purchase.source === "manual") {
    const openBm = billingMonthForManualLedgerPurchase(accountId);
    if (openBm == null) return null;
    return billingMonthForPurchaseFromOpen(accountId, purchase.purchase_date, openBm, statements);
  }
  return billingMonthContainingPurchase(accountId, purchase.purchase_date, statements);
}

/**
 * The `statement_date` an open web-paste bucket is keyed by: the config cycle's close for the
 * month. It is an IDENTITY, not the displayed close — `cc_statements` is unique on
 * (source, statement_date) and several sums group lines by statement date, so a bucket must not
 * move onto the real close (it would share its date with the incoming statement). What the app
 * shows as the close comes from {@link closeDateForBillingMonth}.
 */
export function statementCloseDdMmYyyyForBillingMonth(
  accountId: number,
  billingMonth: string
): string {
  const config = loadCreditCardBillingConfig(accountId);
  const range = billingPeriodIsoRange(billingMonth, config);
  const iso = range?.period_to ?? `${billingMonth}-20`;
  return ddMmYyyyFromIso(iso);
}

/**
 * Displayed close of a billing month, with where it came from — the statement, the feed's
 * SALDO INICIAL, the previous statement's announced next period, or (`estimated`) the config
 * cycle when the bank has published nothing yet.
 */
export function closeDateForBillingMonth(
  accountId: number,
  billingMonth: string
): { close_iso: string; close_ddmmyyyy: string; source: CcCloseSource } {
  const ev = closeEvidenceForBillingMonth(accountId, billingMonth);
  return { close_iso: ev.close_iso, close_ddmmyyyy: ddMmYyyyFromIso(ev.close_iso), source: ev.source };
}
