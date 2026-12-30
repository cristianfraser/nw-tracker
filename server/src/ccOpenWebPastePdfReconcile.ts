import { billingMonthForCcStatement } from "./cards/statementMonth.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "./ccStatementSourceKind.js";
import { merchantsMatchForCrossDedupe } from "./cards/purchases.js";
import { plantedPaymentMatchesStatementLine, type PlantedPaymentRow } from "./ccPlantedPayments.js";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import type { CcStatementLineRow, CcStatementRow } from "./ccStatementsDb.js";
import { dayWithinWindow, daysBetweenIso, isClpSection3Merchant, normalizeMerchantText, parseDdMmYyToIso, RE_USD_SECTION3 } from "nw-tracker-contracts";
import { purchaseAmountsMatch } from "./matching/installmentAmount.js";
import { pairOneToOne } from "./matching/pairing.js";
import { merchantLettersAndDigits } from "./flows/cardLineAdoption.js";
import { bucketLineAnnullableGiven, statementLineRestatingBucketLine, type StatementChargeLike } from "./ccAnnulmentWriters.js";
import { listingLineCurrency } from "./ccFeedCuotaPurchases.js";
import { isHomeCurrency } from "./displayUnits.js";
import { sameCoin } from "./matching/money.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import type { CardLineKind } from "nw-tracker-contracts";

function fieldToIso(raw: string | null | undefined): string | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return parseDdMmYyToIso(t);
}

export function linePurchaseIso(line: Pick<CcStatementLineRow, "transaction_date" | "posting_date">): string | null {
  return fieldToIso(line.transaction_date) ?? fieldToIso(line.posting_date);
}

/** Inclusive [from, to] ISO period covered by the PDF close(s) for a billing month. */
export function closedPeriodIsoRange(
  pdfStatements: readonly Pick<CcStatementRow, "period_from" | "period_to">[]
): { from: string; to: string } | null {
  let from: string | null = null;
  let to: string | null = null;
  for (const st of pdfStatements) {
    const f = fieldToIso(st.period_from);
    const t = fieldToIso(st.period_to);
    if (f && (from == null || f < from)) from = f;
    if (t && (to == null || t > to)) to = t;
  }
  return from && to ? { from, to } : null;
}

/** A bucket or statement line as the settlement reads it (`CcStatementLineRow`'s matching columns). */
export type BucketSettlementLine = Pick<
  CcStatementLineRow,
  "id" | "merchant" | "transaction_date" | "posting_date" | "amount" | "currency" | "installment_flag"
>;

/** A line as the settlement pairs it: with the plastic it names, null when the source states none. */
export type SettledLine = BucketSettlementLine & { origin_card_last4: string | null };

/** A statement line with the currency of the statement it sits on. */
export type StatementLineForMatching<L extends BucketSettlementLine = BucketSettlementLine> = { line: L; currency: string };

/** Everything {@link planBucketSettlement} reads, once the statement's lines are on file. */
export type BucketSettlementInput<L extends SettledLine = SettledLine> = {
  billingMonth: string;
  /** The currencies of the month's statements: each settles the open buckets of its own currency only. */
  statementCurrencies: ReadonlySet<string>;
  /** Inclusive period of the month's statements; null when none prints one (exact matches only). */
  closedPeriod: { from: string; to: string } | null;
  /** The next cycle's first day (`nextPeriodStartIsoForBillingMonth`). */
  nextStart: string;
  /** The month's statement lines, one-shot only, in the reconcile's order (statement, then day text and id). */
  statementLines: readonly StatementLineForMatching<L>[];
  /** The open buckets of this month and later, by month; each bucket's currency and lines in its order. */
  buckets: readonly { billingMonth: string; currency: string; sourceKind: string; lines: readonly L[] }[];
  planted: ReadonlyMap<number, PlantedPaymentRow>;
  /** The planted payments no document bills (`cards/cardPaymentPairing.ts`): the close neither takes nor removes them, and they go on to the open facturación. */
  unbilledPayments: ReadonlySet<number>;
  prepaymentRoles: ReadonlyMap<number, PlanPrepaymentLineRole>;
  /** A bucket line's `cuota_purchase_kind` tag. */
  cuotaPurchaseKind: (lineId: number) => string | null;
  /** What is filed on or linked to a bucket line (`cardLineFiledSignature`), null when nothing: whether two twins are interchangeable. */
  filedSignature: (lineId: number) => string | null;
  /**
   * Whether a plan on file is the one-shot line's purchase, the line's amount in its `currency`
   * (`findPlanForOneShotLine`: a plan is a contract in its statement's currency, so only a plan in
   * the line's currency can be its purchase).
   */
  planCoversOneShot: (merchant: string | null, purchaseIso: string, amount: number, currency: string) => boolean;
  /**
   * The plans the import's documents bring that no line has taken yet: a cuota-tagged bucket line
   * the exact plan match misses (another merchant, a day or two apart) hands its flow to the one
   * such plan of its principal near its day.
   */
  documentPlans: readonly { id: number; purchase_date: string; total_amount: number; currency: string }[];
  /** A line's stored kind (`cc_statement_lines.kind`; the import's own for a document line). */
  lineKind: (lineId: number) => CardLineKind;
  /**
   * The peso refunds of prepaid plans whose credit is not on file yet (`cc_plan_prepayments`,
   * `credit_line_id` null): a statement credit of that amount is the plan's NOTA, never another
   * bucket credit's.
   */
  pendingPrepaymentCredits: readonly number[];
  /**
   * The card's listings state no close (the Lider BCI site), so one may rename a purchase while it settles with nothing to
   * prove the first name gone: both stay in the bucket. The one the statement bills then stands for the other.
   */
  renamesUnproved?: boolean;
};

/** What the statement does to the bucket ({@link planBucketSettlement}). */
export type BucketSettlementPlan = {
  statementCurrencies: ReadonlySet<string>;
  closedPeriod: { from: string; to: string } | null;
  /** Bucket lines the statement settles, deleted (the annulled ones included). */
  toDelete: number[];
  earliestDeletedIso: string | null;
  /** Bucket lines outside the billed cycle, moved to the open facturación. */
  toMove: number[];
  /** Bucket lines kept as annulled purchases, with their annulment day. */
  toAnnul: { id: number; iso: string; annulledOn: string }[];
  /** Each settled bucket line and the statement line that bills it (its flow follows). */
  settledBy: { fromLineId: number; toLineId: number; by: "same_purchase" | "planted_payment" | "plan_prepayment" }[];
  plantedConfirmations: { lineId: number; merchant: string }[];
  keptPrepaymentLines: number[];
  /**
   * In-cycle bucket lines deleted because a statement line carries them under another shape
   * (`statementLineRestatingBucketLine`): the first such line, in `matchable` order.
   */
  restatedBy: { fromLineId: number; toLineId: number }[];
  /** The statement lines no bucket line took, as the annulment matchers read them. */
  matchable: StatementChargeLike[];
  /** Cuota-tagged bucket lines (removed) whose flow goes to the one document plan of their principal near their day. */
  taggedOntoPlan: { fromLineId: number; planId: number }[];
  /** Removed bucket lines a second-chance pairing found several candidates for (paired with none). */
  severalCandidates: number[];
  /**
   * Twins (one day, amount and currency on both sides) whose printed names leave the choice open
   * while the two bucket lines hold different things: the caller refuses the import.
   */
  undecidedTwins: { fromLineIds: [number, number]; toLineIds: [number, number] }[];
};

/**
 * The bucket's settlement against the month's statements (pure): the `open|{M}` bucket is a
 * placeholder for the in-progress cycle; the statement is authoritative once it arrives, and each
 * bucket line is settled against it:
 *
 *  - **On the statement** (same merchant, amount to the unit, date within a day — see
 *    {@link webPasteLineMatchesStatementLine}) → the statement line's row (`settledBy`).
 *    Twins — the bucket and the statement carry the same number of charges of one day, amount and
 *    currency, not all under one name — pair inside their group first ({@link pairTwinCharges}).
 *    Then each line takes the one of its own day, before any takes one a day off: the same purchase made on two days in a
 *    row is two, and one of them may be voided or billed at the next close.
 *    A line left over whose shop's name has the same letters and digits is that purchase too.
 *  - **Inside the billed cycle but not on the statement** → web-paste amounts are
 *    pre-authorization snapshots that don't line up one-to-one with settled lines (several
 *    grocery pre-auths collapse into one charge), so a statement line of the same currency within
 *    four days that has a matching merchant (another amount) or the same amount (another name)
 *    means the statement carries it under another shape → that line's row (`restatedBy`); so does the
 *    one bucket line of its day and money the statement settles, where a rename goes unproved
 *    (`renamesUnproved`). With no
 *    such line the bank voided the purchase and billed nothing for it: it is kept as an ANNULLED
 *    purchase (basis `statement_close`, annulled on the close day; `ccAnnulledPurchases.ts`).
 *    A cuota line, a line a plan covers, a payment and a credit or cuota-tagged line with no
 *    second-chance pair are removed (the statement's plan or its own line supersedes them). The
 *    second chance, one to one or not at all (`mutual_unique`): a refund (stored kind
 *    `card_refund`) is restated by the one unused statement refund of its currency and signed
 *    amount within four days that names the same shop or only the bank's credit wording
 *    (`restatedBy`); a cuota-tagged line goes to the one plan the
 *    documents bring of its principal within four days (`taggedOntoPlan`). Several candidates pair
 *    nothing and are reported (`severalCandidates`).
 *  - **A previously annulled purchase** (`matchable`, for `planAnnulmentSettlements`) the
 *    statement bills after all → the annulment goes and its flow is the statement line's; one the
 *    statement refunds with a real credit keeps the purchase and drops its synthetic refund.
 *  - **Outside the billed cycle and not on the statement** → moved to the open facturación: the
 *    bank did not bill it at this close. The cycle ends BEFORE the next cycle's first day
 *    (`nextPeriodStartIsoForBillingMonth`), which is the close day itself on Santander — a
 *    purchase dated the close day bills next month (24/09/2026 rows sat in «por facturar» the day
 *    after the September close) — and the day after it on BCI.
 *
 * Lines already filed in a LATER bucket (the post-close feed moved them forward) are only
 * settled when the statement carries them after all. Falls back to exact matching alone when the
 * statement lacks a parseable period.
 *
 * A statement settles only the buckets of its own currency (one bucket per card currency and month,
 * `openWebPasteSourcePdf`): each currency's bucket waits for that currency's statement.
 *
 * The statement-line planner (`cards/statementLinePlan.ts`) runs it on the lines as the import will
 * leave them.
 */
export function planBucketSettlement<L extends SettledLine>(input: BucketSettlementInput<L>): BucketSettlementPlan {
  const { statementCurrencies, closedPeriod, nextStart, statementLines, billingMonth } = input;
  const used = new Set<number>();
  const settledBy: BucketSettlementPlan["settledBy"] = [];
  const plantedConfirmations: { lineId: number; merchant: string }[] = [];
  const inCycle = (iso: string): boolean => closedPeriod != null && iso >= closedPeriod.from && iso < nextStart;
  /** A charge the settle may pair by its figures alone: no cuota purchase, payment, prepayment or plan's line. */
  const plainCharge = (line: L, iso: string): boolean =>
    bucketLineAnnullableGiven(line, input.cuotaPurchaseKind(line.id)) &&
    !input.planted.has(line.id) &&
    !input.prepaymentRoles.has(line.id) &&
    !input.planCoversOneShot(line.merchant, iso, line.amount!, line.currency);
  const twins = pairTwinCharges(
    input.buckets
      .filter((b) => b.billingMonth === billingMonth && b.sourceKind === "listing_open" && statementCurrencies.has(b.currency))
      .flatMap((b) => b.lines)
      .filter((l) => {
        const iso = linePurchaseIso(l);
        return iso != null && inCycle(iso) && plainCharge(l, iso);
      }),
    statementLines,
    input.filedSignature
  );
  const reserved = new Set([...twins.pairs.values()].map((s) => s.line.id));
  /** The statement line of each bucket line's own day: the closed month's bucket first, then what was filed later. */
  const sameDay = new Map<number, StatementLineForMatching<L>>();
  const mayMatch = input.buckets.filter((b) => b.billingMonth.localeCompare(billingMonth) >= 0 && statementCurrencies.has(b.currency));
  /** Routed past this close, but of its days: the statement may have billed it here after all. */
  const nearClose = (iso: string | null): boolean => closedPeriod != null && iso != null && iso >= closedPeriod.from && iso <= closedPeriod.to;
  const later = new Set(mayMatch.filter((b) => b.billingMonth !== billingMonth).flatMap((b) => b.lines));
  for (const line of [...mayMatch.filter((b) => b.billingMonth === billingMonth), ...mayMatch.filter((b) => b.billingMonth !== billingMonth)].flatMap((b) => b.lines)) {
    if (twins.pairs.has(line.id) || input.planted.has(line.id) || input.prepaymentRoles.has(line.id)) continue;
    const iso = linePurchaseIso(line);
    if (iso == null || input.unbilledPayments.has(line.id) || (later.has(line) && !nearClose(iso))) continue;
    const hit = statementLines.find((s) => !reserved.has(s.line.id) && linePurchaseIso(s.line) === iso && webPasteLineMatchesStatementLine(line, s));
    if (!hit) continue;
    reserved.add(hit.line.id);
    sameDay.set(line.id, hit);
  }
  const takeMatch = (line: L): boolean => {
    const twin = twins.pairs.get(line.id) ?? sameDay.get(line.id);
    if (twin) {
      used.add(twin.line.id);
      settledBy.push({ fromLineId: line.id, toLineId: twin.line.id, by: "same_purchase" });
      return true;
    }
    const plantedRow = input.planted.get(line.id);
    const prepaymentRole = input.prepaymentRoles.get(line.id);
    let by: BucketSettlementPlan["settledBy"][number]["by"] = "same_purchase";
    const hit = statementLines.find((s) => {
      if (used.has(s.line.id) || reserved.has(s.line.id)) return false;
      if (webPasteLineMatchesStatementLine(line, s)) return (by = "same_purchase"), true;
      if (plantedRow != null && plantedPaymentMatchesStatementLine(plantedRow, s.line)) return (by = "planted_payment"), true;
      if (prepaymentRole != null && planPrepaymentLineMatchesStatementLine(line, prepaymentRole, s)) return (by = "plan_prepayment"), true;
      return false;
    });
    if (!hit) return false;
    used.add(hit.line.id);
    settledBy.push({ fromLineId: line.id, toLineId: hit.line.id, by });
    if (plantedRow) plantedConfirmations.push({ lineId: line.id, merchant: String(hit.line.merchant ?? "") });
    return true;
  };

  const keptPrepaymentLines: number[] = [];
  const toDelete: number[] = [];
  const toMove: number[] = [];
  const inCycleUnmatched: { line: L; purchaseIso: string; sourceKind: string }[] = [];
  let earliestDeleted: string | null = null;
  const remove = (line: L, purchaseIso: string | null): void => {
    toDelete.push(line.id);
    if (purchaseIso && (earliestDeleted == null || purchaseIso < earliestDeleted)) earliestDeleted = purchaseIso;
  };
  for (const bucket of input.buckets) {
    if (bucket.billingMonth.localeCompare(billingMonth) < 0) continue;
    if (!statementCurrencies.has(bucket.currency)) continue;
    const laterBucket = bucket.billingMonth !== billingMonth;
    for (const line of bucket.lines) {
      if (bucketLineCurrency(line) !== bucket.currency) {
        throw new Error(`bucket settlement: line ${line.id} is in ${line.currency}, its bucket in ${bucket.currency}`);
      }
      const purchaseIso = linePurchaseIso(line);
      if (laterBucket) {
        if (input.unbilledPayments.has(line.id)) continue;
        // Routed past this close by the feed or the per-line router: only the statement itself
        // can say the bank billed it here after all; one of the close day only on its own day: an equal one of the day before is another.
        const ofItsDay = sameDay.has(line.id) || input.planted.has(line.id) || input.prepaymentRoles.has(line.id);
        if (nearClose(purchaseIso) && (ofItsDay || purchaseIso !== closedPeriod?.to) && takeMatch(line)) remove(line, purchaseIso);
        continue;
      }
      if (input.unbilledPayments.has(line.id)) {
        toMove.push(line.id);
        continue;
      }
      if (takeMatch(line)) {
        remove(line, purchaseIso);
        continue;
      }
      if (closedPeriod == null || purchaseIso == null) continue;
      if (inCycle(purchaseIso)) {
        // Not on the statement: the prepayment and its credit are no purchases the bank can void.
        if (input.prepaymentRoles.has(line.id)) {
          keptPrepaymentLines.push(line.id);
          continue;
        }
        inCycleUnmatched.push({ line, purchaseIso, sourceKind: bucket.sourceKind });
      } else {
        toMove.push(line.id);
      }
    }
  }

  // The same shop spelled with other punctuation, once every line had its own name's match.
  const sameLetters = new Set<number>();
  for (const { line, purchaseIso, sourceKind } of inCycleUnmatched) {
    if (sourceKind !== "listing_open" || !plainCharge(line, purchaseIso)) continue;
    const name = merchantLettersAndDigits(line.merchant);
    const hit = statementLines.find(
      (s) => !used.has(s.line.id) && name !== "" && name === merchantLettersAndDigits(s.line.merchant) && sameBucketLineFigures(line, s)
    );
    if (!hit) continue;
    used.add(hit.line.id);
    sameLetters.add(line.id);
    settledBy.push({ fromLineId: line.id, toLineId: hit.line.id, by: "same_purchase" });
  }

  // The in-cycle lines no statement line took: restated by one, or voided by the bank.
  const matchable: StatementChargeLike[] = statementLines
    .filter((s) => !used.has(s.line.id))
    .map((s) => ({
      id: s.line.id,
      merchant: s.line.merchant,
      // The line's own amount; a line in another currency than its statement's bills nothing there.
      amount: s.line.currency === s.currency ? s.line.amount : null,
      iso: linePurchaseIso(s.line),
      currency: s.currency,
    }));
  const toAnnul: BucketSettlementPlan["toAnnul"] = [];
  const restatedBy: BucketSettlementPlan["restatedBy"] = [];
  const credits: { line: L; iso: string }[] = [];
  const tagged: { line: L; iso: string }[] = [];
  const lineOf = new Map(input.buckets.flatMap((b) => b.lines).map((l) => [l.id, l]));
  /** The statement line of the one settled purchase of the line's day and money, when the line alone is left beside it. */
  const settledUnderOtherName = (line: L, iso: string): number | null => {
    const samePurchase = (o: L): boolean =>
      o.amount != null && line.amount != null && linePurchaseIso(o) === iso && o.currency === line.currency && sameCoin(o.amount, line.amount, line.currency);
    const settled = settledBy.filter((s) => samePurchase(lineOf.get(s.fromLineId)!));
    const left = inCycleUnmatched.filter((u) => !sameLetters.has(u.line.id) && samePurchase(u.line));
    return settled.length === 1 && left.length === 1 ? settled[0]!.toLineId : null;
  };
  for (const { line, purchaseIso, sourceKind } of inCycleUnmatched) {
    remove(line, purchaseIso);
    if (sameLetters.has(line.id)) continue;
    const isBucket = sourceKind === "listing_open";
    if (!isBucket) continue;
    const cuotaKind = input.cuotaPurchaseKind(line.id);
    if (!bucketLineAnnullableGiven(line, cuotaKind)) {
      if (bucketCreditGetsSecondChance(line, cuotaKind, input.lineKind(line.id))) credits.push({ line, iso: purchaseIso });
      else if (cuotaKind != null && taggedLineGetsSecondChance(line, purchaseIso, input)) tagged.push({ line, iso: purchaseIso });
      continue;
    }
    // A cuota plan is a contract in its statement's currency (`cc_installment_purchases.currency`):
    // only a plan in the line's currency can be its purchase.
    if (line.amount != null && input.planCoversOneShot(line.merchant, purchaseIso, Math.abs(line.amount), line.currency)) {
      continue;
    }
    const restating = statementLineRestatingBucketLine(
      { id: line.id, merchant: line.merchant, currency: line.currency, amount: line.amount, iso: purchaseIso },
      matchable
    );
    if (restating) {
      restatedBy.push({ fromLineId: line.id, toLineId: restating.id });
      continue;
    }
    const renamed = input.renamesUnproved ? settledUnderOtherName(line, purchaseIso) : null;
    if (renamed != null) {
      restatedBy.push({ fromLineId: line.id, toLineId: renamed });
      continue;
    }
    const annulledOn = closedPeriod!.to;
    toAnnul.push({ id: line.id, iso: purchaseIso, annulledOn: purchaseIso > annulledOn ? purchaseIso : annulledOn });
  }

  // A credit the statement prints a few days off, under its own shop's name or the bank's generic
  // credit wording (a nota de crédito, a devolución: the section-3 rules): the one unused statement
  // refund of the same currency and signed amount within the window restates it, when no other
  // bucket credit fits that line either. A credit that names another shop pairs nothing; card
  // payments, traspaso legs and a prepaid plan's pending nota are not candidates.
  const window = MATCH_WINDOWS.feed_mirror.daysAfter;
  const severalCandidates: number[] = [];
  const pendingPrepaymentCredits = new Set(input.pendingPrepaymentCredits.map((a) => -a));
  const creditRights = statementLines.filter(
    (s) =>
      !used.has(s.line.id) &&
      input.lineKind(s.line.id) === "card_refund" &&
      s.line.currency === s.currency &&
      s.line.amount != null &&
      s.line.amount < 0 &&
      linePurchaseIso(s.line) != null &&
      !(isHomeCurrency(s.currency) && pendingPrepaymentCredits.has(s.line.amount))
  );
  const creditPairs = pairOneToOne(credits, creditRights, {
    strategy: "mutual_unique",
    accepts: (b, s) =>
      s.currency === bucketLineCurrency(b.line) &&
      sameCoin(s.line.amount!, b.line.amount!, s.currency) &&
      Math.abs(daysBetweenIso(b.iso, linePurchaseIso(s.line)!)) <= window &&
      (merchantsMatchForCrossDedupe(b.line.merchant, s.line.merchant) || isGenericCreditWording(s.line.merchant, s.currency)),
  });
  for (const p of creditPairs.pairs) restatedBy.push({ fromLineId: p.left.line.id, toLineId: p.right.line.id });
  severalCandidates.push(...creditPairs.ambiguous.map((a) => a.left.line.id));

  // A cuota-tagged line the exact plan match missed: its flow goes to the one plan the documents
  // bring of its principal within the window of its day, when no other tagged line fits that plan.
  const planPairs = pairOneToOne(tagged, input.documentPlans, {
    strategy: "mutual_unique",
    accepts: (t, p) =>
      p.currency === t.line.currency &&
      purchaseAmountsMatch(p.total_amount, t.line.amount!, p.currency) &&
      Math.abs(daysBetweenIso(t.iso, p.purchase_date)) <= window,
  });
  const taggedOntoPlan = planPairs.pairs.map((p) => ({ fromLineId: p.left.line.id, planId: p.right.id }));
  severalCandidates.push(...planPairs.ambiguous.map((a) => a.left.line.id));
  return {
    statementCurrencies,
    closedPeriod,
    toDelete,
    earliestDeletedIso: earliestDeleted,
    toMove,
    toAnnul,
    settledBy,
    plantedConfirmations,
    keptPrepaymentLines,
    restatedBy,
    matchable,
    taggedOntoPlan,
    severalCandidates,
    undecidedTwins: twins.undecided,
  };
}

/** How well a bucket charge's shop agrees with a statement line's: as printed, by the cross-import rule, by letters and digits, not at all. */
function merchantDisagreement(a: string | null, b: string | null): number {
  if (normalizeMerchantText(a) === normalizeMerchantText(b)) return 0;
  if (merchantsMatchForCrossDedupe(a, b)) return 1;
  const letters = merchantLettersAndDigits(a);
  return letters !== "" && letters === merchantLettersAndDigits(b) ? 2 : 3;
}

/**
 * Twin charges paired inside their group (pure). A group is the bucket charges and the statement
 * charges of one day, amount and currency, two or more on each side and as many on one as on the
 * other, not all under one printed name (identical ones pair in print order anyway). Inside it the
 * better agreement of shop names pairs first, then the same plastic, then the order: the Nth bucket
 * line with the Nth statement line, the occurrence order `groupInstallmentLoanChains` tells twin
 * plans apart by. `undecided`: two pairs the names and plastics would let swap, onto statement lines
 * that are not the same text, while the bucket lines hold different things.
 */
function pairTwinCharges<L extends SettledLine>(
  bucketLines: readonly L[],
  statementLines: readonly StatementLineForMatching<L>[],
  filedSignature: (lineId: number) => string | null
): { pairs: Map<number, StatementLineForMatching<L>>; undecided: BucketSettlementPlan["undecidedTwins"] } {
  const pairs = new Map<number, StatementLineForMatching<L>>();
  const undecided: BucketSettlementPlan["undecidedTwins"] = [];
  const name = (l: L): string => normalizeMerchantText(l.merchant);
  const sameCharge = (a: L, b: L): boolean =>
    linePurchaseIso(a) === linePurchaseIso(b) && a.currency === b.currency && sameCoin(a.amount!, b.amount!, a.currency);
  const grouped = new Set<L>();
  for (const first of bucketLines) {
    if (grouped.has(first)) continue;
    const lefts = bucketLines.filter((l) => sameCharge(first, l));
    for (const l of lefts) grouped.add(l);
    const rights = statementLines.filter(
      (s) => !s.line.installment_flag && s.line.currency === s.currency && s.line.amount != null && sameCharge(first, s.line)
    );
    if (lefts.length < 2 || lefts.length !== rights.length) continue;
    if (new Set([...lefts, ...rights.map((r) => r.line)].map(name)).size === 1) continue;
    const distance = (l: L, s: StatementLineForMatching<L>): number => {
      const cards = [l.origin_card_last4, s.line.origin_card_last4];
      return 2 * merchantDisagreement(l.merchant, s.line.merchant) + (cards[0] && cards[1] && cards[0] !== cards[1] ? 1 : 0);
    };
    const chosen = pairOneToOne(lefts, rights, { strategy: "nearest_global", accepts: () => true, distance }).pairs;
    chosen.forEach((p, i) => {
      pairs.set(p.left.id, p.right);
      for (const q of chosen.slice(i + 1)) {
        const [a, b] = [p.right.line, q.right.line];
        if (name(a) === name(b) && a.origin_card_last4 === b.origin_card_last4) continue;
        const kept = [p.distance, q.distance].sort((x, y) => x - y);
        const swapped = [distance(p.left, q.right), distance(q.left, p.right)].sort((x, y) => x - y);
        if (kept[0] !== swapped[0] || kept[1] !== swapped[1]) continue;
        if (filedSignature(p.left.id) === filedSignature(q.left.id)) continue;
        undecided.push({ fromLineIds: [p.left.id, q.left.id], toLineIds: [a.id, b.id] });
      }
    });
  }
  return { pairs, undecided };
}

/** A refund on the bucket (stored kind `card_refund`: no payment, traspaso leg or charge), paired by its signed amount ({@link planBucketSettlement}). */
function bucketCreditGetsSecondChance(line: BucketSettlementLine, cuotaKind: string | null, kind: CardLineKind): boolean {
  if (line.installment_flag || cuotaKind != null || kind !== "card_refund") return false;
  return line.amount != null && line.amount < 0;
}

/**
 * The bank's own wording for a credit, naming no shop: the section-3 rules of
 * `ccStatementLineRules.json` (NOTA DE CREDITO, DCTO COM, …), the peso rule for a peso line, the
 * international one otherwise.
 */
function isGenericCreditWording(merchant: string | null, currency: string): boolean {
  const m = String(merchant ?? "").trim().toUpperCase();
  return isHomeCurrency(currency) ? isClpSection3Merchant(m) : RE_USD_SECTION3.test(m);
}

/** A cuota-tagged one-shot purchase no plan on file in its currency matches exactly ({@link planBucketSettlement}). */
function taggedLineGetsSecondChance(
  line: BucketSettlementLine,
  iso: string,
  input: Pick<BucketSettlementInput, "planCoversOneShot">
): boolean {
  if (line.installment_flag || line.amount == null || !(line.amount > 0)) return false;
  return !input.planCoversOneShot(line.merchant, iso, Math.abs(line.amount), line.currency);
}

/** A bucket line's currency: the one it stores. */
function bucketLineCurrency(line: { currency: string }): string {
  return listingLineCurrency(line);
}

/**
 * The same purchase on the web-paste/feed side and on the statement: one-shot, same merchant
 * (`merchantsMatchForCrossDedupe` — the PDF's glued «(T)» / charge-type columns and the feed's
 * «, CITY» are tolerated), same signed amount in the line's currency (USD to the cent, CLP to the
 * peso), dated within a day of each other (a pending authorization restates a day later). The
 * date bound is what the cross-source reconcile matcher lacks — without it a monthly parking
 * charge of the same amount would match the previous month's.
 */
export function webPasteLineMatchesStatementLine(
  web: BucketSettlementLine,
  stmt: StatementLineForMatching
): boolean {
  return sameBucketLineFigures(web, stmt) && merchantsMatchForCrossDedupe(web.merchant, stmt.line.merchant);
}

/** Which side of a bank-prepaid plan a bucket line is (`cc_plan_prepayments`). */
export type PlanPrepaymentLineRole = "prepayment" | "credit";

/** The statement's own wording for each side of a prepaid plan. */
const PLAN_PREPAYMENT_STATEMENT_MERCHANT: Record<PlanPrepaymentLineRole, RegExp> = {
  prepayment: /^PREPAGO EN CUOTAS$/,
  credit: /^NOTA DE CREDITO$/,
};

/**
 * A bucket line of a plan the bank prepaid, against the statement line that bills it. The feed
 * lists the prepayment and its credit under the purchase's merchant («MP *MERCADOPAGO NT»), the
 * statement prints them as «PREPAGO EN CUOTAS» and «NOTA DE CREDITO» (·4444, 24/11/2026), so the
 * merchant test is the statement's wording for the line's side; currency, amount and day window
 * are any bucket line's.
 */
export function planPrepaymentLineMatchesStatementLine(
  web: BucketSettlementLine,
  role: PlanPrepaymentLineRole,
  stmt: StatementLineForMatching
): boolean {
  const printed = String(stmt.line.merchant ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  return sameBucketLineFigures(web, stmt) && PLAN_PREPAYMENT_STATEMENT_MERCHANT[role].test(printed);
}

/** Same currency, amount to the coin, day within the bucket window: the settle figures of a bucket line against a statement line. */
export function sameBucketLineFigures(web: BucketSettlementLine, stmt: StatementLineForMatching): boolean {
  if (web.installment_flag || stmt.line.installment_flag) return false;
  const currency = bucketLineCurrency(web);
  if (currency !== stmt.currency) return false;
  // Each line's own amount; a statement line in another currency than its statement's is not that purchase.
  if (stmt.line.currency !== currency) return false;
  const a = web.amount;
  const b = stmt.line.amount;
  if (a == null || b == null || a === 0 || !sameCoin(a, b, currency)) return false;
  const wd = linePurchaseIso(web);
  const sd = linePurchaseIso(stmt.line);
  if (!wd || !sd) return false;
  return dayWithinWindow(sd, wd, MATCH_WINDOWS.statement_bucket_line);
}

export function pdfClosedBillingMonthsFromImport(statements: readonly CardCanonicalStatement[]): string[] {
  const months = new Set<string>();
  for (const st of statements) {
    if (st.lines.length === 0) continue;
    if (isListingSourceKind(ccStatementSourceKindOf(st.document))) continue;
    const bm = billingMonthForCcStatement({ statement_date: st.close, period_to: st.period_to });
    if (bm) months.add(bm);
  }
  return [...months].sort();
}
