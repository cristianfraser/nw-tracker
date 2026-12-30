/**
 * A card listing that arrives late: read before a close whose statement is on file, or before a listing already applied.
 *
 * A listing is the bank's list of that moment, so an older one says nothing about what came after: it restates no line, moves
 * none and drops none. What it alone may know is a purchase that came and went, listed then and billed by nothing since. So
 * each of its rows is held to what the later documents say, by the rules that settle an open bucket when its statement comes
 * (`planBucketSettlement`), and ends one of three ways:
 *
 *  - **on file**: a line or a plan stands for it, one row to one of them. Nothing is written;
 *  - **dropped**: a charge nothing stands for, once a later close or a later whole listing shows it gone. It is kept as an
 *    annulled purchase, dated as if the listings had come in order (`listingReads.ts`);
 *  - **left**: everything else is imported as any listing's row is (a currency whose statement is not in yet, a purchase the
 *    next cycle bills, a purchase in cuotas).
 *
 * A credit or a purchase in cuotas of a closed cycle that its statement does not show writes nothing: the statement is what
 * the bank billed, and settling a bucket removes such a line too.
 */
import { cardLineKindOfAmount, daysBetweenIso, type CardLineKind } from "nw-tracker-contracts";
import { chileDayOf, bucketLineAnnullableGiven } from "../ccAnnulmentWriters.js";
import { annulOpenBucketLines, listAnnulledPurchases } from "../ccAnnulledPurchases.js";
import { closedPeriodIsoRange, linePurchaseIso, planBucketSettlement, type SettledLine } from "../ccOpenWebPastePdfReconcile.js";
import { applyCardLinePlanDetailed } from "../ccCrossImportDedupe.js";
import { isStatementSourceKind } from "../ccStatementSourceKind.js";
import { listCcStatementsForAccount, type CcStatementRow } from "../ccStatementsDb.js";
import { upsertCcStatementHeader } from "../ccStatementsImport.js";
import {
  creditCardMasterMetaForAccount,
  isCcCuotaBillingReferenceMerchant,
  isCcSaldoInicialMerchant,
  listingLineStoredAmount,
  listingStatements,
  type CcListingLine,
} from "../ccWebPasteParse.js";
import { db } from "../db.js";
import { sameCoin } from "../matching/money.js";
import { MATCH_WINDOWS } from "../matching/windows.js";
import { minorAmountSql } from "../moneySql.js";
import { billingMonthContainingPurchase, nextPeriodStartIsoForBillingMonth, pdfClosedBillingMonthsForAccount } from "./facturacion.js";
import { requireStoredCardLineKind } from "./lineKinds.js";
import { listingMerchantsMatch } from "./listingLinePlan.js";
import { droppedOn, newerListingRead, noteAnnulmentListed } from "./listingReads.js";
import { findPlanAmong, listPlansForLineMatching, merchantsMatchForCrossDedupe, merchantsSame, planRows } from "./purchases.js";

export type OlderListingRows = {
  /** The rows nothing accounts for yet, imported as any listing's. */
  left: CcListingLine[];
  /** The rows a line on file stands for, and that line. */
  onFile: Map<CcListingLine, number>;
  /** Those of `onFile` whose line has another name or amount: likely the row's purchase, no proof of whose plastic it is. */
  anotherShape: Set<CcListingLine>;
  /** Purchases the bank listed and dropped. */
  dropped: { row: CcListingLine; day: string; basis: "feed_drop" | "statement_close" }[];
  /** Annulled purchases the listing shows. */
  annulments: number[];
};

type FileLine = SettledLine & { kind: string | null; source_kind: string; billing_month: string | null };
type Row = { row: CcListingLine; line: SettledLine; iso: string };

const selLines = db.prepare(
  `SELECT l.id, l.merchant, l.transaction_date, l.posting_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency,
          l.installment_flag, l.origin_card_last4, l.kind, s.source_kind, s.id AS statement_id
   FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND s.currency = ? AND l.installment_flag = 0 ORDER BY s.id, l.transaction_date, l.id`
);

const isReference = (row: CcListingLine): boolean => isCcSaldoInicialMerchant(row.merchant) || isCcCuotaBillingReferenceMerchant(row.merchant);

type CloseSince = { month: string; period: { from: string; to: string }; sure: boolean };

/**
 * The closes of `currency` after what the listing had seen: `sure` false when only the bank's delay in rolling its list says so.
 * A month in `closed` with no statement of the currency closed by its others' (`bucketsNotComing.ts` settles its bucket at once).
 */
function closesSince(statements: readonly CcStatementRow[], currency: string, closed: ReadonlySet<string>, statedCloseIso: string | null, readOn: string): CloseSince[] {
  const months = new Map<string, CcStatementRow[]>();
  for (const st of statements) {
    if (!isStatementSourceKind(st.source_kind) || !st.billing_month) continue;
    const month = st.billing_month;
    if (st.currency !== currency && (!closed.has(month) || statements.some((o) => o.billing_month === month && o.currency === currency && isStatementSourceKind(o.source_kind)))) continue;
    months.set(st.billing_month, [...(months.get(st.billing_month) ?? []), st]);
  }
  return [...months].sort(([a], [b]) => a.localeCompare(b)).flatMap(([month, sts]): CloseSince[] => {
    const period = closedPeriodIsoRange(sts);
    if (!period) return [];
    // A listing that states its close names the cycle it lists. One that states none lists the cycle of its day, and the bank
    // rolls it the night after the close, so the day after may show either.
    if (statedCloseIso != null) return period.to > statedCloseIso ? [{ month, period, sure: true }] : [];
    const past = daysBetweenIso(period.to, readOn);
    return past <= 0 ? [{ month, period, sure: true }] : past === 1 ? [{ month, period, sure: false }] : [];
  });
}

/** What becomes of each row of a late listing; null for one that is the newest and precedes no close on file. Writes nothing. */
export function olderListingRows(
  accountId: number,
  rows: readonly CcListingLine[],
  opts: { observedAt: string; statedCloseIso: string | null }
): OlderListingRows | null {
  const readOn = chileDayOf(opts.observedAt);
  const statements = listCcStatementsForAccount(accountId);
  const near = MATCH_WINDOWS.feed_mirror.daysAfter;
  const newer = newerListingRead(accountId, opts.observedAt);
  const closedMonths = pdfClosedBillingMonthsForAccount(accountId);
  const closesOf = new Map([...new Set(rows.map((r) => r.currency))].map((c) => [c, closesSince(statements, c, closedMonths, opts.statedCloseIso, readOn)]));
  if (!newer && [...closesOf.values()].every((c) => c.length === 0)) return null;

  const out: OlderListingRows = { left: [], onFile: new Map(), anotherShape: new Set(), dropped: [], annulments: [] };
  const left = new Set<CcListingLine>(rows.filter(isReference));
  const annulments = listAnnulledPurchases(accountId).filter((a) => !a.bank_credit);
  const annulmentsShown = new Set<number>();
  const plans = planRows([accountId]).map((p) => ({ id: p.id, purchase_date: String(p.purchase_date).slice(0, 10), total_amount: p.total_amount, currency: p.currency, merchant: p.merchant }));
  const planMatchers = listPlansForLineMatching(accountId);
  const plansTaken = new Set<number>();
  /** The plan the row's purchase became: its total, its shop, near its day, one row to one plan. */
  const takePlan = (r: Row): boolean => {
    const amount = r.line.amount ?? 0;
    const fits = plans
      .filter((p) => !plansTaken.has(p.id) && p.currency === r.row.currency && sameCoin(p.total_amount, amount, p.currency) && merchantsMatchForCrossDedupe(p.merchant, r.row.merchant))
      .map((p) => ({ id: p.id, days: Math.abs(daysBetweenIso(p.purchase_date, r.iso)) }))
      .filter((p) => p.days <= near)
      .sort((a, b) => a.days - b.days || a.id - b.id);
    if (!fits[0]) return false;
    plansTaken.add(fits[0].id);
    return true;
  };
  /** Whether a plan covers a row: one no other row became, or a cuota of one (the Lider site lists each again at its purchase day). */
  const planCovers = (merchant: string | null, iso: string, amount: number, currency: string): boolean =>
    findPlanAmong(planMatchers.filter((p) => !plansTaken.has(p.id) || !sameCoin(p.total_amount, amount, p.currency)), merchant, iso, amount, currency) != null;
  for (const [currency, closes] of closesOf) {
    const byId = new Map<number, Row>();
    rows.forEach((row, i) => {
      if (row.currency !== currency || left.has(row)) return;
      const id = -(i + 1);
      const line: SettledLine = {
        id, merchant: row.merchant, transaction_date: row.transaction_date, posting_date: null, amount: listingLineStoredAmount(row), currency, installment_flag: false, origin_card_last4: null,
      };
      byId.set(id, { row, line, iso: row.transaction_date });
    });
    const monthOf = new Map(statements.map((st) => [st.id, st.billing_month]));
    const file = (selLines.all(accountId, currency) as (Omit<FileLine, "installment_flag" | "billing_month"> & { statement_id: number })[]).map(
      (l): FileLine => ({ ...l, installment_flag: false, billing_month: monthOf.get(l.statement_id) ?? null })
    );
    const kindOf = new Map(file.map((l) => [l.id, l.kind]));
    const lineKind = (id: number): CardLineKind => {
      const r = byId.get(id);
      if (!r) return requireStoredCardLineKind(kindOf.get(id), id);
      return cardLineKindOfAmount({ installment_flag: false, merchant: r.line.merchant, amount: r.line.amount, currency, statement_currency: currency });
    };
    const used = new Set<number>();
    const cuotaKind = (id: number): string | null => byId.get(id)?.row.cuota_purchase?.kind ?? null;
    const settle = (month: string, closedPeriod: { from: string; to: string }, nextStart: string, against: readonly FileLine[], pending: readonly Row[]) =>
      planBucketSettlement<SettledLine>({
        billingMonth: month,
        statementCurrencies: new Set([currency]),
        closedPeriod,
        nextStart,
        statementLines: against.filter((l) => !used.has(l.id)).map((line) => ({ line, currency })),
        buckets: [{ billingMonth: month, currency, sourceKind: "listing_open", lines: pending.map((r) => r.line) }],
        planted: new Map(),
        unbilledPayments: new Set(),
        prepaymentRoles: new Map(pending.filter((r) => r.row.plan_prepayment).map((r) => [r.line.id, "prepayment" as const])),
        filedSignature: () => null,
        cuotaPurchaseKind: cuotaKind,
        planCoversOneShot: planCovers,
        documentPlans: plans,
        lineKind,
        pendingPrepaymentCredits: [],
      });

    // The rows the bank already lists in cuotas are the plans' first.
    let pending = [...byId.values()].filter((r) => r.row.cuota_purchase == null || !takePlan(r));
    /** Rows of a closed cycle its statement does not print as they are: a loose match of the statement, or none. */
    const loose: { r: Row; line: number | null }[] = [];
    for (const { month, period, sure } of closes) {
      const billed = file.filter((l) => l.source_kind !== "listing_open" && l.billing_month === month);
      const plan = settle(month, period, nextPeriodStartIsoForBillingMonth(accountId, month, statements).iso, billed, pending);
      const settled = new Set<number>();
      for (const s of plan.settledBy) {
        out.onFile.set(byId.get(s.fromLineId)!.row, s.toLineId);
        used.add(s.toLineId);
        settled.add(s.fromLineId);
      }
      if (!sure) {
        // The day after the close the list may still show the cycle just billed, under the names it had: a row of that cycle is
        // the one free line of its money. Any other row may be the new cycle's.
        for (const s of plan.restatedBy) {
          const r = byId.get(s.fromLineId)!;
          const line = billed.find((l) => l.id === s.toLineId)!;
          if (used.has(line.id) || !sameCoin(line.amount ?? 0, r.line.amount ?? 0, currency)) continue;
          out.onFile.set(r.row, line.id);
          out.anotherShape.add(r.row);
          used.add(line.id);
          settled.add(r.line.id);
        }
      } else {
        const restated = new Map(plan.restatedBy.map((s) => [s.fromLineId, s.toLineId]));
        for (const id of [...plan.toDelete, ...plan.keptPrepaymentLines]) {
          if (settled.has(id)) continue;
          settled.add(id);
          loose.push({ r: byId.get(id)!, line: restated.get(id) ?? null });
        }
      }
      pending = pending.filter((r) => !settled.has(r.line.id));
    }

    // A purchase already annulled, listed under its own name: before anything of the same money stands for it.
    const annulmentOf = (r: Row): number | null => {
      const fits = annulments
        .filter((a) => !annulmentsShown.has(a.id) && a.currency === currency && sameCoin(a.amount, r.line.amount ?? 0, currency) && merchantsSame(a.merchant, r.row.merchant))
        .map((a) => ({ id: a.id, days: Math.abs(daysBetweenIso(a.purchase_date, r.iso)) }))
        .filter((a) => a.days <= near)
        .sort((a, b) => a.days - b.days || a.id - b.id);
      return fits[0]?.id ?? null;
    };
    const takeAnnulment = (r: Row): boolean => {
      const id = annulmentOf(r);
      if (id == null) return false;
      annulmentsShown.add(id);
      return true;
    };
    // The same purchase, annulled under the name another listing gave it: the one annulment of its day and money, for the one row.
    const takeRenamedAnnulment = (r: Row, rows: readonly Row[]): boolean => {
      const samePurchase = (day: string, amount: number): boolean => day === r.iso && sameCoin(amount, r.line.amount ?? 0, currency);
      const fits = annulments.filter((a) => !annulmentsShown.has(a.id) && a.currency === currency && samePurchase(a.purchase_date, a.amount));
      if (fits.length !== 1 || rows.filter((o) => samePurchase(o.iso, o.line.amount ?? 0)).length !== 1) return false;
      annulmentsShown.add(fits[0]!.id);
      return true;
    };
    const open = file.filter((l) => l.source_kind === "listing_open");
    /** The rows nothing stands for; `billed`: the statement of their cycle is on file, so its close settles them. */
    const unexplained: { r: Row; billed: boolean }[] = [];
    // The Lider site can list a purchase twice while it settles, under the acquirer's name and the store's
    // (`listedTwiceCandidates`). Its cupo of that day proves it only on that day: here the row beside it, on file, does.
    const listedTwice = (r: Row): number | undefined => {
      if (opts.statedCloseIso != null) return undefined;
      const twins = [...byId.values()].filter(
        (t) => t !== r && t.iso === r.iso && sameCoin(t.line.amount ?? 0, r.line.amount ?? 0, currency) && !listingMerchantsMatch(t.row.merchant, r.row.merchant, true)
      );
      return twins.length === 1 ? out.onFile.get(twins[0]!.row) : undefined;
    };
    const dropOrLeave = ({ r, billed }: (typeof unexplained)[number]): void => {
      if (takeRenamedAnnulment(r, [...byId.values()])) return;
      const twin = listedTwice(r);
      if (twin != null) {
        out.onFile.set(r.row, twin);
        out.anotherShape.add(r.row);
        return;
      }
      const annullable = bucketLineAnnullableGiven(r.line, cuotaKind(r.line.id)) && !planCovers(r.row.merchant, r.iso, r.line.amount!, currency);
      const drop = annullable ? droppedOn(accountId, { currency, purchase_date: r.iso }, opts.observedAt) : null;
      // A cycle that closed with its statement still to come: the newer listing rolled on and says nothing of it.
      if (drop && (billed || drop.basis === "feed_drop")) out.dropped.push({ row: r.row, ...drop });
      else if (!billed) left.add(r.row);
    };

    for (const { r, line } of loose) {
      if (takePlan(r) || takeAnnulment(r)) continue;
      if (line != null) {
        out.onFile.set(r.row, line);
        out.anotherShape.add(r.row);
        continue;
      }
      // Authorized before the close, posted after it: the next cycle's line is the purchase.
      const later = file.find((l) => {
        if (used.has(l.id) || l.amount == null || !sameCoin(l.amount, r.line.amount ?? 0, currency) || !merchantsMatchForCrossDedupe(l.merchant, r.row.merchant)) return false;
        const iso = linePurchaseIso(l);
        return iso != null && Math.abs(daysBetweenIso(iso, r.iso)) <= near;
      });
      if (later) {
        used.add(later.id);
        out.onFile.set(r.row, later.id);
        continue;
      }
      unexplained.push({ r, billed: true });
    }

    if (!newer) {
      for (const r of pending) left.add(r.row);
      for (const u of unexplained) dropOrLeave(u);
      continue;
    }
    // The open cycle: a listing applied since is what the bank says of it now.
    const plan = settle("open", { from: "0000-01-01", to: "9999-12-31" }, "9999-12-31", open, pending);
    const settledBy = new Map(plan.settledBy.map((s) => [s.fromLineId, s.toLineId]));
    const restatedBy = new Map(plan.restatedBy.map((s) => [s.fromLineId, s.toLineId]));
    for (const r of pending) {
      const line = settledBy.get(r.line.id);
      if (line != null) {
        out.onFile.set(r.row, line);
        continue;
      }
      if (takePlan(r) || takeAnnulment(r)) continue;
      const loosely = restatedBy.get(r.line.id);
      if (loosely != null) {
        out.onFile.set(r.row, loosely);
        out.anotherShape.add(r.row);
      } else unexplained.push({ r, billed: false });
    }
    for (const u of unexplained) dropOrLeave(u);
  }
  out.left = rows.filter((r) => left.has(r));
  out.annulments = [...annulmentsShown];
  return out;
}

const dropEmptyBucket = db.prepare(`DELETE FROM cc_statements WHERE id = ? AND NOT EXISTS (SELECT 1 FROM cc_statement_lines WHERE statement_id = cc_statements.id)`);

/** Keeps each dropped purchase as an annulled one: written as a line of its cycle's bucket, as its listing in time would have, and annulled there. */
export function writeDroppedPurchases(accountId: number, dropped: OlderListingRows["dropped"], opts: { observedAt: string; evidence: string }): void {
  if (dropped.length === 0) return;
  const { cardGroup, cardLast4 } = creditCardMasterMetaForAccount(accountId);
  for (const { row, day, basis } of dropped) {
    const month = billingMonthContainingPurchase(accountId, row.transaction_date);
    // Keyed after the equal purchases already annulled, as a listing keys the equal rows it shows.
    const equal = listAnnulledPurchases(accountId).filter(
      (a) => a.purchase_date === row.transaction_date && a.currency === row.currency && sameCoin(a.amount, row.amount, row.currency) && merchantsSame(a.merchant, row.merchant)
    ).length;
    const copies = Array.from({ length: equal + 1 }, () => row);
    const { statements } = listingStatements(accountId, cardGroup, cardLast4, copies, { lineBillingMonths: copies.map(() => month) });
    const bucket = statements[0]!;
    const line = bucket.lines[equal]!;
    const statement = { ...bucket, lines: [line] };
    const { statementId, existed } = upsertCcStatementHeader(accountId, statement, [line]);
    const { inserted } = applyCardLinePlanDetailed(accountId, { deleteLineIds: [], insert: [{ statementId, statement, line, dedupeKey: line.document.dedupe_key, stamp: true }] });
    const { plan, annulled } = annulOpenBucketLines(accountId, inserted, { annulledOn: day, basis, evidence: opts.evidence });
    applyCardLinePlanDetailed(accountId, plan);
    if (!existed) dropEmptyBucket.run(statementId);
    noteAnnulmentListed(annulled[0]!.id, opts.observedAt);
  }
}
