import type { CardUnbilledMovementsPayload } from "nw-tracker-contracts";
import { applyLinePlanReportingRefusals, cardLineWrite, insertLines, runFinancingLinks } from "./cards/lineWrites.js";
import type { RefusedPlanMerge } from "./ccCrossImportDedupe.js";
import { noteCardLineWritten } from "./cards/lineWriteSession.js";
import { withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { cardAccountForIssuerNumber } from "./cards/documentAccount.js";
import { listingLineFromCardListingLine } from "./cardListingLines.js";
import type { CcListingLine } from "./ccWebPasteParse.js";
import { requireLoadedCurrency } from "./ingestCurrencies.js";
import { assertFeedClosesMatchStatements, recordFeedBillingClose } from "./ccBillingCloses.js";
import { verifyStatementsByFeedClose } from "./cards/statementVerification.js";
import { latestFeedBillingClose } from "./cards/facturacion.js";
import { creditCardMasterMetaForAccount, webPasteListingDedupeKeys } from "./ccWebPasteParse.js";
import type { ListingLinePlanReport } from "./cards/listingLinePlanApply.js";
import { listAnnulledPurchases } from "./ccAnnulledPurchases.js";

import { ymCompare } from "./calendarMonth.js";
import { billingMonthContainingPurchase, targetBillingMonthForManualImports } from "./cards/facturacion.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { db } from "./db.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import {
  createPlansForFeedCuotaPurchases,
  tagFeedCuotaPurchaseLines,
  type CcFeedPlanCreated,
} from "./ccFeedCuotaPurchases.js";
import {
  feedMirrorCurrencies,
  planOpenBucketMirror,
  type CcFeedMirrorAnnulled,
  type CcFeedMirrorResult,
  type FeedMirrorProof,
} from "./ccFeedMirror.js";
import {
  annulUnlistedLines,
  chileDayOf,
  settleRelistedAnnulments,
  type CcRelistedAnnulment,
} from "./ccAnnulmentWriters.js";
import { checkListingCupoIdentityAfterWrite, listingCupoIdentities, listingCupoIdentityTerms, type ListingCupoIdentity } from "./ccListingCupoIdentity.js";
import type { ListingCountedRow } from "./cards/listingLinePlan.js";
import { feedDropAgreesWithBankCupo, planCupoGap, type CcCupoGapReport, type CcListingShortReport } from "./ccAnnulmentCupoGap.js";
import { matchPlanPrepayments, recordPlanPrepayments, type CcPlanPrepaymentPaired } from "./ccPlanPrepayments.js";
import type { PlantedPaymentMatchResult } from "./ccPlantedPayments.js";
import type { PlantedSamePurchase } from "./ccPlantedCharges.js";
import { learnAdditionalPlastics, plasticOfCardLine, type AdditionalPlasticEvidence } from "./cards/additionalCardPlastics.js";
import { UNNAMED_ADDITIONAL_CARD } from "./ccAdditionalCardLine.js";
import { olderListingRows, writeDroppedPurchases, type OlderListingRows } from "./cards/olderListing.js";
import { noteAnnulmentListed, recordListingRead, redateListedAnnulments } from "./cards/listingReads.js";
import { recordLinesListed } from "./cards/lineLastListed.js";
import { settleRenamedRelistings } from "./cards/renamedRelistings.js";
import { maxFirstSeenSeq } from "./flows/flowFirstSeen.js";
import type { CcInstallmentFirstDueNudge } from "./ccWebPasteInstallmentNudge.js";
import {
  bankCupoCaptureFromListing,
  recordBankCupoCapture,
  type BankCupoCaptureResult,
} from "./santanderBankCupo.js";
import { addCalendarMonths, addDaysIso } from "nw-tracker-contracts";
import {
  ccIssuerBySlug,
  requireCcIssuerSlug,
  type CcIssuer,
  type CcIssuerSlug,
  type CcListingFeedBatchKind,
} from "./ccIssuers.js";

/** A card's latest close as a listing states it: date + billed total per currency (debt-positive). */
export type CardListingClose = {
  /** The issuer's account number. */
  account: string;
  close_iso: string;
  /** The billed total per currency the listing names; null when it did not state that currency. */
  saldo_inicial: Readonly<Record<string, number | null>>;
};

/** The close the listing states (the feed's SALDO INICIAL), as recorded for this import. */
export type CardListingCloseImport = {
  close_iso: string;
  billing_month: string;
  /** `new` the first time this close is seen, `seen` on the daily repeats. */
  status: "new" | "seen";
  /** The close's billed total per currency on record (a currency the feed never stated is absent). */
  saldo_inicial: Readonly<Record<string, number>>;
  /**
   * The facturación this feed's rows are filed under by default: the month after the close. A
   * row dated in a later cycle than that month's (a close-day purchase on the close day itself,
   * before the listing rolls) is filed under its own cycle's month instead (`feedLineBillingMonths`).
   */
  rows_billing_month: string;
  /** Rows of this feed filed under a later facturación than `rows_billing_month`. */
  lines_in_later_cycle: number;
  /** Lines already on file under an earlier month that this post-close feed still lists. */
  lines_moved_forward: number;
  /**
   * For a provisionally closed month: the bank's total in CLP (USD at the pay-by) next to the
   * app's own estimate for it (únicos + cuotas) — a gap is purchases the fetches missed, a
   * mis-scheduled cuota, or pre-authorizations the statement will settle differently.
   */
  provisional_check: { bank_total_clp: number; app_estimate_clp: number } | null;
};

export type CardListingAccountImportResult = {
  account: string;
  account_id: number;
  lines_parsed: number;
  inserted: number;
  skipped_duplicate: number;
  /** Cuota-billing reference rows (`CUOT: N OPER: M`) the feed lists at a facturación close. */
  skipped_cuota_billing: number;
  /** Rows that are the later-day listing of a purchase the app planted (`ccPlantedCharges.ts`). */
  skipped_planted_same_purchase: PlantedSamePurchase[];
  batch_id: number | null;
  feed_close: CardListingCloseImport | null;
  /** Feed cuota purchases with a known count, turned into plans (`ccFeedCuotaPurchases.ts`). */
  plans_created: CcFeedPlanCreated[];
  /** Hand-entered plans whose first cuota the feed's type moved. */
  first_due_nudges: CcInstallmentFirstDueNudge[];
  /** Bucket lines tagged as cuota purchases whose count is not known yet. */
  cuota_lines_tagged: number;
  /**
   * Lines the bank no longer lists (`ccFeedMirror.ts`): restatements deleted, voided purchases
   * annulled (`mirror.annulled`); null when no currency's listing was proved complete.
   */
  mirror: CcFeedMirrorResult | null;
  /** Every purchase this listing annulled, by either proof (the feed mirror's or the cupo gap's). */
  annulled: CcFeedMirrorAnnulled[];
  /** Per currency the cupo gap judged (no proof from the listing itself, a bank cupo in hand). */
  cupo_gap: CcCupoGapReport[];
  /**
   * Currencies whose dropped purchases were NOT annulled because the same session's bank cupo still
   * counts them (a short listing): kept as they are, reported as a notice.
   */
  listing_short: CcListingShortReport[];
  /** Annulments undone because the listing shows the purchase again. */
  relisted_annulments: CcRelistedAnnulment[];
  /** Planted payment lines the listing replaced or confirmed (`ccPlantedPayments.ts`). */
  planted_payments: PlantedPaymentMatchResult;
  /** Every plan of the card the bank paid off at once, as the listing now shows (`ccPlanPrepayments.ts`). */
  plan_prepayments: CcPlanPrepaymentPaired[];
  /**
   * What the listing line planner did, row by row (`cards/listingLinePlan.ts`): rows restated onto
   * their line on file, inserted, skipped and why, what it could not pair; null for an empty listing.
   */
  listing_plan: ListingLinePlanReport | null;
  /**
   * A listing that states no close (the Lider BCI site), per currency the bank reported a cupo in:
   * its completeness proof by the cupo identity, and the same identity read against the app after
   * the write (`fault`: a proved listing left the app off the bank). Empty for a listing proved by
   * its close (the Santander feed).
   */
  cupo_identity: ListingCupoIdentity[];
  /**
   * Merges a card-line write of this listing refused because they would put two cuota plans on one
   * flow (the listing's own write, the mirror, the cupo gap): the lines stay; each write that
   * refused one raised a «Card line merge refused» notification.
   */
  refused_plan_merges: RefusedPlanMerge[];
};

export type CardUnbilledMovementsImportResult = {
  /** The document the listing came from (the feeder's source ref, e.g. the fetched file's name). */
  source: string;
  accounts: CardListingAccountImportResult[];
  /** The bank's own cupo per card and currency the same session read (`cc_bank_cupo_*`). */
  bank_cupo: BankCupoCaptureResult;
};

/**
 * The facturación each feed row is filed under: the LATER of the feed's own month (the one after
 * its SALDO INICIAL close — everything a post-close listing shows is unbilled, so never earlier)
 * and the cycle containing the row's date (`billingMonthContainingPurchase`: statement, feed and
 * announced closes plus the issuer's close-day rule). The bank rolls the unbilled list the night
 * AFTER a close day: on the close day itself the evening listing still opens with the previous
 * SALDO INICIAL, so a purchase dated that day — which Santander bills in the NEXT cycle, its
 * next period starting ON the close day — would otherwise sit a day in the closing month's bucket
 * and inflate its provisional estimate until the next listing moved it forward. A pending
 * authorization carries a date too; a row with no ISO date throws, never a guess.
 */
export function feedLineBillingMonths(
  accountId: number,
  lines: readonly CcListingLine[],
  feedBillingMonth: string
): string[] {
  if (lines.length === 0) return [];
  const statements = listCcStatementsForAccount(accountId);
  return lines.map((line) => {
    const own = billingMonthContainingPurchase(accountId, line.transaction_date, statements);
    return ymCompare(own, feedBillingMonth) > 0 ? own : feedBillingMonth;
  });
}

/**
 * The facturación each row of a listing that states no close is filed under when the listing arrives after its cycle: the
 * cycle it was read in, or a later one the row is dated in. In today's open facturación the statement of that cycle, once it
 * comes, would not settle them. The day after a close whose statement is not in yet counts as the closed cycle's: the site may
 * not have rolled its list. Undefined for a listing of today's open cycle, whose rows `listingStatements` files.
 */
function lateBillingMonths(accountId: number, lines: readonly CcListingLine[], readOn: string): string[] | undefined {
  const dayBefore = billingMonthContainingPurchase(accountId, addDaysIso(readOn, -1));
  const billed = listCcStatementsForAccount(accountId).some((st) => st.billing_month === dayBefore && isStatementSourceKind(st.source_kind));
  const readIn = billed ? billingMonthContainingPurchase(accountId, readOn) : dayBefore;
  return readOn < chileCalendarTodayYmd() && ymCompare(readIn, targetBillingMonthForManualImports(accountId)) < 0 ? feedLineBillingMonths(accountId, lines, readIn) : undefined;
}

/**
 * Record the feed's close and say which month each row is filed under (`feedLineBillingMonths`);
 * the listing line planner then moves each line the feed still lists into its row's bucket. One
 * transaction: a cross-check failure (the SALDO INICIAL disagrees with an imported statement of the
 * same close) leaves no observation.
 */
function applyFeedClose(
  accountId: number,
  close: CardListingClose,
  lines: CcListingLine[],
  sourceFile: string
): { close: Omit<CardListingCloseImport, "provisional_check">; lineBillingMonths: string[] } {
  return db.transaction(() => {
    const recorded = recordFeedBillingClose(accountId, {
      close_iso: close.close_iso,
      saldo_inicial: close.saldo_inicial,
      source_file: sourceFile,
    });
    assertFeedClosesMatchStatements(accountId);
    // The statement this close is of may have come first, with no figure of its own to verify it.
    verifyStatementsByFeedClose(accountId);
    const rowsBillingMonth = addCalendarMonths(recorded.close.billing_month, 1);
    // After the close is on record: it is evidence for the cycles the lines fall in.
    const lineBillingMonths = feedLineBillingMonths(accountId, lines, rowsBillingMonth);
    return {
      close: {
        close_iso: recorded.close.close_date,
        billing_month: recorded.close.billing_month,
        status: recorded.status,
        saldo_inicial: recorded.close.saldo_inicial,
        rows_billing_month: rowsBillingMonth,
        lines_in_later_cycle: lineBillingMonths.filter((m) => m !== rowsBillingMonth).length,
        // The planner's restates move each listed line into its row's bucket (`applyCardListing`).
        lines_moved_forward: 0,
      },
      lineBillingMonths,
    };
  })();
}

function provisionalCheck(
  accountId: number,
  billingMonth: string
): CardListingCloseImport["provisional_check"] {
  const row = billingDetailCacheForAccount(accountId).facturaciones.find(
    (f) => f.billing_month === billingMonth
  );
  if (!row?.is_provisional_close || row.provisional_estimate_total == null) return null;
  return {
    bank_total_clp: row.facturado_total ?? 0,
    app_estimate_clp: row.provisional_estimate_total,
  };
}

/**
 * Apply one `card.unbilled_movements` listing (`sourceRef` = the feeder's document identity; it
 * keys the feed close and the cupo capture, so a resend of the same document is a repeat).
 *
 * Re-applying the same listing is harmless: every row goes through the listing line planner
 * (`cards/listingLinePlan.ts`), so a row a line on file already stands for restates that line (the
 * same row again writes nothing new). That is what makes a daily fetch of an overlapping window
 * (the feed returns the whole unbilled period every time) safe to run.
 *
 * A listing that states a card's latest close (the feed's SALDO INICIAL) records it
 * (`cc_feed_billing_closes`), and since everything a post-close listing shows is unbilled by
 * definition, every row is filed under the facturación AFTER it — or under its own date's cycle
 * when that is later (`feedLineBillingMonths`) — and any line already filed under an earlier
 * month that the listing still shows follows it forward.
 */
export function applyCardUnbilledMovements(
  payload: CardUnbilledMovementsPayload,
  sourceRef: string
): CardUnbilledMovementsImportResult {
  const closes = new Map<string, CardListingClose>();
  for (const card of payload.cards) {
    if (!card.close) continue;
    closes.set(card.account.number, {
      account: card.account.number,
      close_iso: card.close.date,
      // The contract's close names its currencies as keys (`billed`): read as a map by currency code.
      saldo_inicial: Object.fromEntries(
        Object.entries(card.close.billed).map(([currency, amount]) => [requireLoadedCurrency(currency, "card.unbilled_movements close"), amount])
      ),
    });
  }
  // Read before any line is written, recorded after them: the check compares it with the ledger this
  // listing leaves behind. Before the cards too: it teaches the contract each of them is named by.
  const bankCupo = bankCupoCaptureFromListing(payload.issuer_balances);
  const issuer = listingIssuer(payload);

  const accounts: CardListingAccountImportResult[] = [];
  withExpenseLinkSyncDeferred(() => {
    for (const card of payload.cards) {
      const accountId = cardAccountForIssuerNumber(card.account);
      // One card-line write per card: the close, the plans, the lines, the tags and the mirror
      // land together and the card re-syncs once.
      const listed = cardLineWrite(accountId, "card feed", () =>
        applyCardListing(accountId, card, closes, bankCupo, sourceRef, listingFeedOf(card.account.issuer).batch_kind, new Date(payload.observed_at).toISOString())
      );
      // After the write's re-sync: the check reads the facturación the write left.
      accounts.push({
        ...listed,
        feed_close: listed.feed_close
          ? { ...listed.feed_close, provisional_check: provisionalCheck(accountId, listed.feed_close.billing_month) }
          : null,
      });
    }
    // Tagged cuota purchases (count unknown) are marked after their card's write: one more pass,
    // so a facturado one of them paid gets its PAGO tonight rather than at the next card write.
    runFinancingLinks();
  });
  return {
    source: sourceRef,
    accounts,
    bank_cupo: issuer ? recordBankCupoCapture(issuer, sourceRef, bankCupo, closes) : { status: "absent" },
  };
}

/** The issuer's listing feed (`CC_ISSUERS`); an issuer no feeder reads throws. */
function listingFeedOf(issuerSlug: string): NonNullable<CcIssuer["listing_feed"]> {
  const feed = ccIssuerBySlug(issuerSlug)?.listing_feed;
  if (!feed) throw new Error(`card.unbilled_movements: issuer «${issuerSlug}» has no listing feed`);
  return feed;
}

/**
 * The one issuer a listing is from: its cards' and its balance rows' (a feeder reads one bank per
 * session, so the cupo capture is that issuer's). Null when the listing names no card and states no
 * balances; a listing with balances it cannot attribute (no card, no row) or naming two issuers
 * throws.
 */
function listingIssuer(payload: CardUnbilledMovementsPayload): CcIssuerSlug | null {
  const balances = payload.issuer_balances;
  const named = new Set<string>(payload.cards.map((c) => c.account.issuer));
  if (balances?.status === "observed") for (const r of balances.rows) named.add(r.account.issuer);
  if (named.size > 1) throw new Error(`card.unbilled_movements: one listing names several issuers (${[...named].sort().join(", ")})`);
  const only = [...named][0];
  if (only == null) {
    if (balances === undefined) return null;
    throw new Error("card.unbilled_movements: the balances name no issuer and the listing has no card");
  }
  listingFeedOf(only);
  return requireCcIssuerSlug(only, "card.unbilled_movements");
}

/** One card of a listing, inside its card-line write. */
function applyCardListing(
  accountId: number,
  card: CardUnbilledMovementsPayload["cards"][number],
  closes: Map<string, CardListingClose>,
  bankCupo: ReturnType<typeof bankCupoCaptureFromListing>,
  sourceRef: string,
  batchKind: CcListingFeedBatchKind,
  observedAt: string
): Omit<CardListingAccountImportResult, "feed_close"> & { feed_close: Omit<CardListingCloseImport, "provisional_check"> | null } {
  const listed = card.lines.map((line) => listingLineFromCardListingLine(line));
  // A listing read before a close or a listing already on file adds only what it alone knows.
  const older = olderListingRows(accountId, listed, { observedAt, statedCloseIso: closes.get(card.account.number)?.close_iso ?? null });
  const lines = older ? older.left : listed;
  const droppedAfterSeq = maxFirstSeenSeq();
  // Before any write: a prepayment no plan (or several) explains throws, the document stays staged.
  const prepaymentMatches = matchPlanPrepayments(accountId, lines);
  const close = closes.get(card.account.number);
  const applied = close ? applyFeedClose(accountId, close, lines, sourceRef) : null;
  const bankUsed: Record<string, number> = {};
  if (bankCupo.status === "present") {
    for (const row of bankCupo.rows) if (row.account_id === accountId) bankUsed[row.currency] = row.cupo_utilizado;
  }
  const fetchedOnIso = chileDayOf(observedAt);
  // The window the listing covers and the currencies it proves complete (the planner's cross-name
  // pass and, after the lines, the mirror read them). A listing with a close on record (the
  // Santander feed): from that close, per currency its SALDO INICIAL row or the bank's cupo identity
  // against the close. A listing that states no close (the Lider BCI site): from the app's latest
  // close, per currency the full cupo identity (facturado + cuotas por facturar + listed rows).
  const recordedClose = applied ? null : latestFeedBillingClose(accountId);
  const closeOnRecord = applied?.close ?? recordedClose;
  let windowStartIso: string | null = null;
  let proof: FeedMirrorProof = {};
  let identities: ListingCupoIdentity[] = [];
  let prove: ((counted: readonly ListingCountedRow[]) => ReadonlySet<string>) | undefined;
  const identityDay = bankCupo.status === "present" ? chileDayOf(bankCupo.observed_at) : fetchedOnIso;
  if (closeOnRecord) {
    const stated = new Set<string>();
    for (const [currency, amount] of Object.entries(close?.saldo_inicial ?? {})) if (amount != null) stated.add(currency);
    windowStartIso = applied?.close.close_iso ?? recordedClose?.close_date ?? null;
    proof = windowStartIso ? feedMirrorCurrencies({ stated, closeOnRecord, lines: listed, bankUsed }) : {};
  } else if (!older) {
    // The identity counts the rows as the app will once they are written, so it is read from the
    // listing line plan (`insertLines`' `prove`).
    const terms = listingCupoIdentityTerms(accountId, { observedYmd: identityDay, bankUsed });
    windowStartIso = terms?.windowStartIso ?? null;
    proof = {};
    if (terms) {
      prove = (counted) => {
        const byIdentity = listingCupoIdentities(terms, counted);
        proof = byIdentity.proof;
        identities = byIdentity.identities;
        return new Set(Object.keys(byIdentity.proof));
      };
    }
  }
  // Every row through the listing line planner: a row a purchase on file already is restates that line.
  const result = insertLines(
    accountId,
    { lines, errors: [] },
    batchKind,
    {
      ...(applied ? { targetBillingMonth: applied.close.rows_billing_month, lineBillingMonths: applied.lineBillingMonths } : { lineBillingMonths: lateBillingMonths(accountId, lines, fetchedOnIso) }),
      ...(card.listing_order ? { listingOrder: card.listing_order } : {}),
      listing: { windowStartIso, provedCurrencies: new Set(older ? [] : Object.keys(proof)), ...(prove ? { prove } : {}) },
    }
  );
  // The row → the line it stands on (restated, inserted, or the planted charge it was skipped for):
  // every later step reads this pairing instead of matching again.
  const rowLines = listingRowLines(accountId, lines, result.row_line_ids, result.listing_plan);
  const lineOfRow = (line: CcListingLine) => rowLines.get(line) ?? null;
  const feedClose = applied ? { ...applied.close, lines_moved_forward: result.listing_plan?.moved_line_ids.length ?? 0 } : null;
  const relistedAnnulments = settlePlannedRelistedAnnulments(accountId, lines, result.listing_plan, rowLines);
  if (relistedAnnulments.some((r) => r.outcome !== "left_standing")) noteCardLineWritten(accountId);
  // After the lines: a cuota purchase's plan is made over its own line, which stays under it.
  const plansCreated = createPlansForFeedCuotaPurchases(accountId, lines, sourceRef, lineOfRow);
  const tagged = tagFeedCuotaPurchaseLines(accountId, lines, lineOfRow);
  const planPrepayments = recordPlanPrepayments(accountId, lines, prepaymentMatches, lineOfRow);
  // A close with nothing to write (no movements, or only repeats) changed the facturación state
  // all the same: the card re-syncs.
  if (feedClose && (feedClose.status === "new" || feedClose.lines_moved_forward > 0)) noteCardLineWritten(accountId);
  // Last: everything this listing shows is now on file, so what the buckets hold beyond it is
  // what the bank dropped.
  const annulled: CcFeedMirrorAnnulled[] = [];
  const listingShort: CcListingShortReport[] = [];
  const refusedPlanMerges: RefusedPlanMerge[] = [...result.refused_plan_merges];
  let mirror: CcFeedMirrorResult | null = null;
  if (!older && windowStartIso && Object.keys(proof).length > 0) {
    const mirrorPlan = planOpenBucketMirror(accountId, { windowStartIso, proof, feedLines: lines, listedOnIso: fetchedOnIso, rowLines });
    // First what the mirror restates (deleted or folded into the row's line): the app's owed the
    // annulment check reads must be the ledger without those second copies.
    refusedPlanMerges.push(...applyLinePlanReportingRefusals(accountId, "card feed mirror", { deleteLineIds: mirrorPlan.plan.deleteLineIds, fold: mirrorPlan.plan.fold ?? [] }));
    // A currency with the session's bank cupo in hand annuls only what that cupo agrees was dropped.
    let toAnnul = mirrorPlan.toAnnul;
    if (bankCupo.status === "present") {
      const kept = new Set<number>();
      for (const currency of [...new Set(toAnnul.map((l) => l.currency))].sort()) {
        const used = bankUsed[currency];
        if (used == null) continue;
        const ofCurrency = toAnnul.filter((l) => l.currency === currency);
        const verdict = feedDropAgreesWithBankCupo(accountId, { currency, bankUsed: used, observedAt: bankCupo.observed_at, lines: ofCurrency });
        if (verdict.agrees) continue;
        listingShort.push(verdict.report);
        for (const l of ofCurrency) kept.add(l.id);
      }
      toAnnul = toAnnul.filter((l) => !kept.has(l.id));
    }
    // The annulment rows are written before their lines go.
    const dropped = annulUnlistedLines(accountId, toAnnul, { fetchedOnIso, basis: "feed_drop", evidence: sourceRef, droppedAfterSeq });
    refusedPlanMerges.push(...applyLinePlanReportingRefusals(accountId, "card feed mirror", { deleteLineIds: dropped.plan.deleteLineIds, fold: [] }));
    mirrorPlan.result.annulled = dropped.annulled;
    annulled.push(...dropped.annulled);
    mirror = mirrorPlan.result;
  }
  // A currency the listing could not prove complete, with the bank's own cupo in hand: judged by
  // the change in the gap between the bank and the app (`ccAnnulmentCupoGap.planCupoGap`), after
  // everything above is written, so the app's side is the ledger this listing leaves behind.
  const cupoGap: CcCupoGapReport[] = [];
  if (!older && bankCupo.status === "present") {
    // Every currency the bank reported a cupo in, in a fixed order.
    for (const currency of Object.keys(bankUsed).sort()) {
      const used = bankUsed[currency]!;
      // A proved currency is judged by the mirror, except where its feed_drop was withheld above: the gap's change proof may still name the one real drop.
      if (proof[currency] != null && !listingShort.some((r) => r.currency === currency)) continue;
      const gap = planCupoGap(accountId, {
        currency,
        bankUsed: used,
        observedAt: bankCupo.observed_at,
        feedCloseIso: close?.close_iso ?? null,
        feedLines: lines,
        rowLines,
      });
      cupoGap.push(gap.report);
      if (gap.toAnnul) {
        const one = annulUnlistedLines(accountId, [gap.toAnnul], { fetchedOnIso, basis: "cupo_gap", evidence: sourceRef, droppedAfterSeq });
        refusedPlanMerges.push(...applyLinePlanReportingRefusals(accountId, "card feed cupo gap", one.plan));
        annulled.push(...one.annulled);
      } else if (gap.toFold) {
        refusedPlanMerges.push(...applyLinePlanReportingRefusals(accountId, "card feed cupo gap", { deleteLineIds: [], fold: [gap.toFold] }));
      }
    }
  }
  relistedAnnulments.push(...settleRenamedRelistings(accountId));
  if (older) {
    writeDroppedPurchases(accountId, older.dropped, { observedAt, evidence: sourceRef });
    for (const id of older.annulments) noteAnnulmentListed(id, observedAt);
  }
  learnAdditionalPlastics(accountId, listedPlasticsBilled(accountId, lines, result.listing_plan, older));
  recordLinesListed([...rowLines.values(), ...(older?.onFile.values() ?? [])], fetchedOnIso, observedAt);
  const short = new Set(listingShort.map((r) => r.currency));
  recordListingRead(accountId, observedAt, [...listed.map((l) => l.currency), ...Object.keys(proof), ...Object.keys(bankUsed)], new Set(Object.keys(proof).filter((c) => !short.has(c))));
  if (older) redateListedAnnulments(accountId);
  // A listing proved by its cupo identity: the same identity against the app the write left.
  const cupoIdentity = checkListingCupoIdentityAfterWrite(accountId, identityDay, identities);
  return {
    account: card.account.number,
    account_id: accountId,
    lines_parsed: listed.length,
    inserted: result.inserted,
    skipped_duplicate: result.skipped_duplicate + (older ? listed.length - older.left.length - older.dropped.length : 0),
    skipped_cuota_billing: result.skipped_cuota_billing,
    skipped_planted_same_purchase: result.skipped_planted_same_purchase,
    batch_id: result.batch_id,
    feed_close: feedClose,
    plans_created: plansCreated,
    first_due_nudges: result.installment_first_due_nudges ?? [],
    cuota_lines_tagged: tagged.length,
    mirror,
    annulled,
    cupo_gap: cupoGap,
    listing_short: listingShort,
    relisted_annulments: relistedAnnulments,
    planted_payments: result.planted_payments,
    plan_prepayments: planPrepayments,
    listing_plan: result.listing_plan,
    cupo_identity: cupoIdentity,
    refused_plan_merges: refusedPlanMerges,
  };
}

/**
 * A planned listing's row → the line it stands on (`cards/listingLinePlan.ts`): the line it was
 * restated or inserted on (`row_line_ids`, by the row's one-shot key), or the planted charge it was
 * skipped for. A row with no line (a statement line or a plan stands for it) is absent.
 */
function listingRowLines(
  accountId: number,
  lines: readonly CcListingLine[],
  rowLineIds: Readonly<Record<string, number>>,
  report: ListingLinePlanReport | null
): Map<CcListingLine, number> {
  if (!report) {
    // An empty listing writes nothing and plans nothing.
    if (lines.length === 0) return new Map();
    throw new Error(`card feed: account ${accountId}'s listing was planned but reports no plan`);
  }
  const keys = webPasteListingDedupeKeys(creditCardMasterMetaForAccount(accountId).cardGroup, lines);
  const planted = new Map(report.skipped.filter((k) => k.reason === "planted_charge" && k.line_id != null).map((k) => [k.row_key, k.line_id!]));
  const out = new Map<CcListingLine, number>();
  lines.forEach((line, i) => {
    const id = rowLineIds[keys[i]!] ?? planted.get(keys[i]!);
    if (id != null) out.set(line, id);
  });
  return out;
}

/** The rows the listing marks «additional» that a statement already bills, each with the plastic the statement prints. */
function listedPlasticsBilled(
  accountId: number,
  lines: readonly CcListingLine[],
  report: ListingLinePlanReport | null,
  older: OlderListingRows | null
): AdditionalPlasticEvidence[] {
  const keys = webPasteListingDedupeKeys(creditCardMasterMetaForAccount(accountId).cardGroup, lines);
  const additional = new Set(keys.filter((_, i) => lines[i]!.holder === "additional"));
  const billedLines = [
    ...(report?.skipped ?? []).flatMap((k) => (k.reason === "statement_line" && k.line_id != null && additional.has(k.row_key) ? [k.line_id] : [])),
    ...[...(older?.onFile ?? [])].flatMap(([row, lineId]) => (row.holder === "additional" && !older!.anotherShape.has(row) ? [lineId] : [])),
  ];
  return billedLines.flatMap((id) => {
    const billed = plasticOfCardLine(id);
    return billed ? [{ listed: UNNAMED_ADDITIONAL_CARD, ...billed }] : [];
  });
}

/**
 * The annulments a planned listing's rows re-list (the planner's pass 4): each is handed to the line
 * its row was written on, or — the row skipped as a plan's purchase — to the plan (`settleRelistedAnnulments`).
 */
function settlePlannedRelistedAnnulments(
  accountId: number,
  lines: readonly CcListingLine[],
  report: ListingLinePlanReport | null,
  rowLines: ReadonlyMap<CcListingLine, number>
): CcRelistedAnnulment[] {
  if (!report || report.relisted_annulments.length === 0) return [];
  const keys = webPasteListingDedupeKeys(creditCardMasterMetaForAccount(accountId).cardGroup, lines);
  const rowByKey = new Map(lines.map((line, i) => [keys[i]!, line]));
  const annulments = new Map(listAnnulledPurchases(accountId).map((a) => [a.id, a]));
  const pending = report.relisted_annulments.map(({ row_key, annulment_id }) => {
    const annulment = annulments.get(annulment_id);
    const feedLine = rowByKey.get(row_key);
    if (!annulment || !feedLine) throw new Error(`card feed: planned re-listing of annulment ${annulment_id} by row «${row_key}» names what is not on file`);
    return { annulment, feedLine };
  });
  return settleRelistedAnnulments(accountId, pending, (p) => rowLines.get(p.feedLine) ?? null);
}
