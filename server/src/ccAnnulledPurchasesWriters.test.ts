import { minorAmountSql } from "./moneySql.js";
import { toMinorIn } from "./displayUnits.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { learnCardContract } from "./cards/documentAccount.js";
import { flowArrival, recordCardLineFlowFirstSeen, recordPlanFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { applyListing, balanceRow, listing, listingCard, listingLine } from "./test/cardListingPayloads.js";
import { judgeLatestBankCupoCapture } from "./ccBankCupoCheck.js";
import { listAnnulledPurchases, annulOpenBucketLines } from "./ccAnnulledPurchases.js";
import { annulledOwedAtYmd } from "./ccAnnulledPurchasesRead.js";
import { importStatementOnFile } from "./test/statementOnFile.js";
import { resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { webPasteLineDedupeKey, type CcListingLine } from "./ccWebPasteParse.js";
import { snapshotCardDerivedTables } from "./test/snapshotTables.js";
import { openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { recheckCardPaymentTies } from "./cards/cardPaymentTies.js";
import { cardRelistTieKey } from "./cards/renamedRelistings.js";
import { listPlansForLineMatching } from "./cards/purchases.js";
import { applyLinePlan } from "./cards/lineWrites.js";
import { settleRelistedAnnulments } from "./ccAnnulmentWriters.js";
import { getFlowCategory } from "./flows/flowCategories.js";
import { getFlowNote, setFlowNote } from "./flows/flowNotes.js";
import { foldRetiredFlowOfDocumentInto } from "./flows/flowAdoption.js";
import { ensureFlowForKey, flowIdForKey } from "./flows/flowIdentity.js";
import { planExpenseKey } from "./ccCrossImportDedupe.js";

const restoreDerivedCardState = snapshotCardDerivedTables();

const LAST4 = "9966";
const BANK_ACCOUNT = "800099990066";
const CARD_GROUP = "santander";
const AUG_CLP = 3_400_000;
const AUG_USD = 412.35;

describe("annulled purchases: the writers", () => {
  let accountId = 0;
  let feedSeq = 0;

  function insertStatement(opts: {
    source: string;
    date: string;
    from?: string | null;
    to?: string | null;
    currency: "clp" | "usd";
    monto?: number | null;
    nextFrom?: string | null;
    nextTo?: string | null;
  }): number {
    return Number(
      db
        .prepare(
          `INSERT INTO cc_statements (
             account_id, card_group, source_pdf, statement_date, period_from, period_to,
             card_last4, layout, currency, monto_facturado_minor, next_period_from, next_period_to
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'compact', ?, ?, ?, ?)`
        )
        .run(
          accountId,
          CARD_GROUP,
          opts.source,
          opts.date,
          opts.from ?? null,
          opts.to ?? null,
          LAST4,
          opts.currency,
          opts.monto == null ? null : toMinorIn(opts.monto, opts.currency),
          opts.nextFrom ?? null,
          opts.nextTo ?? null
        ).lastInsertRowid
    );
  }

  function webLine(dateIso: string, merchant: string, clp: number): CcListingLine {
    return { transaction_date: dateIso, merchant, currency: "clp", amount: clp, raw_line: merchant };
  }

  /** A bucket line with the key a feed row gives it (pesos, debt-positive; negative = a credit). */
  function insertLine(statementId: number, dateIso: string, merchant: string, clp: number, withKey = true): number {
    const [y, m, d] = dateIso.split("-");
    const key = webPasteLineDedupeKey(CARD_GROUP, webLine(dateIso, merchant, clp));
    return Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (
             statement_id, transaction_date, merchant, amount_minor, installment_flag, dedupe_key, parser_row_id, raw_line
           ) VALUES (?, ?, ?, ?, 0, ?, ?, 'vitest')`
        )
        .run(statementId, `${Number(d)}/${Number(m)}/${y}`, merchant, clp, withKey ? key : null, withKey ? `web:${key}` : null)
        .lastInsertRowid
    );
  }

  /** A per-line category override (what keeps the line's flow alive once the line goes). */
  function overrideCategory(lineId: number): number {
    const cat = db.prepare(`SELECT id FROM cc_expense_categories ORDER BY id LIMIT 1`).get() as { id: number };
    db.prepare(`INSERT INTO cc_expense_line_categories (statement_line_id, category_id) VALUES (?, ?)`).run(lineId, cat.id);
    return cat.id;
  }

  const lineExists = (id: number): boolean => db.prepare(`SELECT 1 FROM cc_statement_lines WHERE id = ?`).get(id) !== undefined;
  const annulments = () => listAnnulledPurchases(accountId);

  function bucket(): number {
    return insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
  }

  type Feed = {
    lines: CcListingLine[] | ReturnType<typeof listingLine>[];
    /** The listing states the SALDO INICIAL close (Santander); false = a BCI-style listing with none. */
    close?: boolean;
    bankUsed?: { clp: number; usd: number };
    observedAt?: string;
  };

  function feed(opts: Feed) {
    const ref = `card-movements-vitest-annul-${++feedSeq}.json`;
    const observed = opts.observedAt ?? "2026-09-20T01:00:00.000Z";
    return applyListing(
      listing(
        [
          listingCard(
            BANK_ACCOUNT,
            opts.lines as ReturnType<typeof listingLine>[],
            opts.close === false ? null : { date: "2026-08-25", clp: AUG_CLP, usd: AUG_USD }
          ),
        ],
        opts.bankUsed
          ? {
              status: "observed",
              observed_at: observed,
              rows: [
                balanceRow(BANK_ACCOUNT, LAST4, "clp", 12_000_000, opts.bankUsed.clp),
                balanceRow(BANK_ACCOUNT, LAST4, "usd", 12_000, opts.bankUsed.usd),
              ],
            }
          : undefined,
        observed
      ),
      ref
    ).accounts[0]!;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-20T15:00:00Z"));
    const group = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    const importKey = `credit_card_master|santander|vitest-annulled-${LAST4}`;
    accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · annulled', ?, ?)`)
        .run(group.id, importKey, importKey).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
       VALUES (?, 21, 20, ?, 'santander')`
    ).run(accountId, LAST4);
    insertStatement({
      source: "vitest 2026-08-25 clp.pdf",
      date: "25/08/2026",
      from: "23/07/2026",
      to: "25/08/2026",
      currency: "clp",
      monto: AUG_CLP,
      nextFrom: "25/08/2026",
      nextTo: "24/09/2026",
    });
    insertStatement({ source: "vitest 2026-08-25 usd.pdf", date: "25/08/2026", from: "23/07/2026", to: "25/08/2026", currency: "usd", monto: AUG_USD });
    learnCardContract({ issuer: "santander", number: BANK_ACCOUNT }, LAST4);
  });

  afterEach(() => {
    resolveAppMessages(cardRelistTieKey(accountId));
    vi.useRealTimers();
    db.prepare(`DELETE FROM cc_annulled_purchases WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_bank_cupo_captures WHERE source_file LIKE 'card-movements-vitest-annul-%'`).run();
    db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM flow_categories WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_installment_purchases WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM flows WHERE from_account_id = ? OR to_account_id = ?`).run(accountId, accountId);
    db.prepare(`DELETE FROM import_batches WHERE raw_text LIKE ?`).run(`%"account_id":${accountId},%`);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    restoreDerivedCardState();
  });

  // ── the feed mirror ──────────────────────────────────────────────────────────────────────────

  it("annuls a purchase a SALDO-INICIAL listing no longer shows, keeping its key and flow", () => {
    const sept = bucket();
    const kept = insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
    const voided = insertLine(sept, "2026-09-10", "VITEST VOIDED STORE", 71_300);
    const key = resolveCcExpensePurchaseKey(voided);
    const catId = overrideCategory(voided);

    const result = feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)] });
    expect(lineExists(voided)).toBe(false);
    expect(lineExists(kept)).toBe(true);
    const [row] = annulments();
    expect(row).toMatchObject({
      currency: "clp",
      amount: 71_300,
      merchant: "VITEST VOIDED STORE",
      purchase_date: "2026-09-10",
      annulled_on: "2026-09-19", // the Chile day of the 01:00Z fetch
      basis: "feed_drop",
      purchase_key: key,
      bank_credit: 0,
    });
    // The line's override went with it; the purchase keeps the category as its «Único» row, and
    // the flow it hangs on is the one the annulment records.
    expect(row!.flow_id).not.toBeNull();
    expect(getFlowCategory(accountId, key)).toMatchObject({ category_id: catId });
    expect(row!.evidence).toMatch(/^card-movements-vitest-annul-/);
    expect(result.mirror?.removed).toEqual([]);
    expect(result.mirror?.annulled.map((a) => a.id)).toEqual([voided]);
    expect(result.annulled).toHaveLength(1);
    // The walk: the purchase on its day, minus it on the annulment day.
    expect(annulledOwedAtYmd(accountId, "2026-09-09").size).toBe(0);
    expect([...annulledOwedAtYmd(accountId, "2026-09-10")]).toEqual([["clp", 71_300]]);
    expect(annulledOwedAtYmd(accountId, "2026-09-19").size).toBe(0);
  });

  // ── a short listing: the same session's bank cupo must agree with a feed_drop ──────────────────

  it("annuls nothing when the bank's cupo still counts the line the listing lacks (a short listing), and says so", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
    const voided = insertLine(sept, "2026-09-10", "VITEST VOIDED STORE", 71_300);
    // The app owes 3.481.300; the bank counts all of it, so the listing is what is short.
    const result = feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)], bankUsed: { clp: AUG_CLP + 81_300, usd: AUG_USD } });
    expect(lineExists(voided)).toBe(true);
    expect(annulments()).toHaveLength(0);
    expect(result.annulled).toHaveLength(0);
    expect(result.listing_short).toMatchObject([{ currency: "clp", unpaired_lines: 1, unpaired_amount: 71_300 }]);
  });

  it("annuls the line when the bank's cupo dropped it too", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
    const voided = insertLine(sept, "2026-09-10", "VITEST VOIDED STORE", 71_300);
    const result = feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)], bankUsed: { clp: AUG_CLP + 10_000, usd: AUG_USD } });
    expect(lineExists(voided)).toBe(false);
    expect(annulments()).toHaveLength(1);
    expect(result.listing_short).toEqual([]);
  });

  it("mixed: one real drop and one false one agree with neither the whole nor the part, so nothing is annulled", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-02", "VITEST KEPT", 5_000);
    const tienda = insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
    const voided = insertLine(sept, "2026-09-10", "VITEST VOIDED STORE", 71_300);
    // The bank dropped only the 71.300; the listing also lacks the 10.000 it still counts.
    const result = feed({ lines: [listingLine("2026-09-02", "VITEST KEPT", 5_000)], bankUsed: { clp: AUG_CLP + 15_000, usd: AUG_USD } });
    expect(lineExists(tienda)).toBe(true);
    expect(lineExists(voided)).toBe(true);
    expect(annulments()).toHaveLength(0);
    expect(result.listing_short).toMatchObject([{ currency: "clp", unpaired_lines: 2 }]);
  });

  it("folds a renamed restatement into the line another row already stands for, and deletes a re-settled pre-authorization", () => {
    const sept = bucket();
    const voided = insertLine(sept, "2026-09-03", "CONVENIO P.A.T.", 24_156);
    const catId = overrideCategory(voided);
    const settled = insertLine(sept, "2026-09-07", "SEG AUTO VITEST", 24_156);
    const preAuth = insertLine(sept, "2026-09-08", "SUPERMERCADO VITEST", 10_000);
    const result = feed({
      lines: [
        listingLine("2026-09-07", "SEG AUTO VITEST", 24_156),
        listingLine("2026-09-09", "SUPERMERCADO VITEST", 10_500),
      ],
    });
    // The same shop at another amount is never restated (the listing line planner): the settled row
    // is a new line, the pre-authorization goes as a re-settlement, with no carry. A genuine
    // settlement and a voided purchase beside a new one at the shop read alike (see the next test).
    expect(result.mirror!.removed.map((r) => r.id)).toEqual([voided, preAuth]);
    expect(lineExists(voided)).toBe(false);
    expect(lineExists(preAuth)).toBe(false);
    expect(lineExists(settled)).toBe(true);
    // The renamed restatement is a second copy of the settled row's purchase: folded into its line
    // (what was filed on it follows), never deleted with a carry.
    expect(db.prepare(`SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = ?`).get(settled)).toEqual({ category_id: catId });
    expect(result.listing_plan?.restated).toEqual([]);
    expect(result.listing_plan?.inserted).toBe(1);
    expect(annulments()).toEqual([]);
  });

  it("a purchase the bank voided beside a new one at the same shop: the new one arrives, the voided line goes", () => {
    const sept = bucket();
    const voided = insertLine(sept, "2026-09-08", "UBER VITEST", 5_000);
    overrideCategory(voided);
    const voidedFlow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(voided) as { flow_id: number }).flow_id;
    const result = feed({ lines: [listingLine("2026-09-10", "UBER VITEST", 7_300)] });
    // The new purchase is its own line, stamped as an arrival; the voided line is removed as a
    // re-settlement (no annulment, nothing carried onto the new line).
    expect(result.listing_plan).toMatchObject({ inserted: 1, restated: [], unpaired_line_ids: [voided] });
    expect(result.mirror!.removed.map((r) => r.id)).toEqual([voided]);
    expect(lineExists(voided)).toBe(false);
    expect(annulments()).toEqual([]);
    const fresh = db
      .prepare(`SELECT l.id, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.flow_id FROM cc_statement_lines l WHERE l.statement_id = ? ORDER BY l.id`)
      .all(sept) as { id: number; amount: number; flow_id: number }[];
    expect(fresh.map((l) => l.amount)).toEqual([7_300]);
    expect(fresh[0]!.flow_id).not.toBe(voidedFlow);
    expect(flowArrival(fresh[0]!.flow_id).kind).toBe("stamped");
  });

  it("a pre-authorization dropped an import after its settled row was written is still a re-settlement", () => {
    const sept = bucket();
    const preAuth = insertLine(sept, "2026-09-08", "SUPERMERCADO VITEST", 10_000);
    // Import 1 lists both rows: the settled one is written now, the pre-authorization stays listed.
    feed({ lines: [listingLine("2026-09-08", "SUPERMERCADO VITEST", 10_000), listingLine("2026-09-09", "SUPERMERCADO VITEST", 10_500)] });
    expect(lineExists(preAuth)).toBe(true);
    // Import 2 (later): the bank dropped the pre-authorization; the settled row was written before.
    const second = feed({ lines: [listingLine("2026-09-09", "SUPERMERCADO VITEST", 10_500)] });
    expect(second.mirror!.removed.map((r) => r.id)).toEqual([preAuth]);
    expect(lineExists(preAuth)).toBe(false);
    expect(annulments()).toEqual([]);
  });

  it("a voided line carries nothing onto an unrelated same-amount purchase that was on file before it", () => {
    const sept = bucket();
    const older = insertLine(sept, "2026-09-11", "OTRO NOMBRE SPA", 71_300);
    const voided = insertLine(sept, "2026-09-10", "VITEST VOIDED STORE", 71_300);
    const result = feed({ lines: [listingLine("2026-09-11", "OTRO NOMBRE SPA", 71_300)] });
    expect(result.mirror!.removed).toEqual([]);
    expect(lineExists(voided)).toBe(false);
    expect(lineExists(older)).toBe(true);
    expect(annulments()).toHaveLength(1);
    expect(annulments()[0]).toMatchObject({ amount: 71_300, basis: "feed_drop" });
  });

  it("keeps the deletion limit over annulled and restated lines together", () => {
    const sept = bucket();
    for (let i = 1; i <= 13; i++) insertLine(sept, "2026-09-10", `COMERCIO ${i}`, 1_000 + i);
    expect(() => feed({ lines: [listingLine("2026-09-15", "OTRO COMERCIO", 5_000)] })).toThrow(/no longer lists 13 open-bucket lines/);
    expect(annulments()).toEqual([]);
  });

  // ── the cupo gap ─────────────────────────────────────────────────────────────────────────────

  /**
   * A listing with no SALDO INICIAL (BCI's shape) and the bank's cupo; judged right after, as the
   * nightly does. `residual`: a stable difference the app does not model (BCI's cuota rounding), so
   * the cupo identity does not hold and the listing proves nothing — the cupo gap's domain. With 0
   * the identity (facturado + cuotas por facturar + listed rows = the bank's) proves it complete.
   */
  function noCloseFeed(lines: ReturnType<typeof listingLine>[], bankClp: number, observedAt: string, residual = 120) {
    const result = feed({ lines, close: false, bankUsed: { clp: bankClp + residual, usd: AUG_USD + (residual === 0 ? 0 : 1) }, observedAt });
    judgeLatestBankCupoCapture({ issuer: "santander" });
    return result;
  }

  it("annuls the one unlisted charge the bank's gap moved by, on a listing with no close", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
    const merc = insertLine(sept, "2026-09-10", "VITEST VOIDED", 71_300);
    // Observation 1: bank and app agree (facturado + both lines); the check stores `ok`.
    const first = noCloseFeed(
      [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-10", "VITEST VOIDED", 71_300)],
      AUG_CLP + 81_300,
      "2026-09-20T01:00:00.000Z"
    );
    expect(first.cupo_gap.map((g) => [g.currency, g.outcome])).toEqual([
      ["clp", "no_reference"],
      ["usd", "no_reference"],
    ]);
    expect(lineExists(merc)).toBe(true);

    // Observation 2: the bank stopped counting 71.300 and its listing no longer shows it.
    const second = noCloseFeed([listingLine("2026-09-03", "VITEST TIENDA", 10_000)], AUG_CLP + 10_000, "2026-09-20T12:00:00.000Z");
    const clp = second.cupo_gap.find((g) => g.currency === "clp")!;
    // The card carries 120 the app does not model: the reference is that difference, the gap moved 71.300.
    expect(clp).toMatchObject({ residual_now: 71_180, residual_ref: -120, reference: "smallest", delta: 71_300, candidates: 1, outcome: "annulled" });
    expect(second.cupo_identity.map((c) => [c.currency, c.holds])).toEqual([["clp", false], ["usd", false]]);
    expect(second.mirror).toBeNull();
    expect(lineExists(merc)).toBe(false);
    expect(annulments()).toHaveLength(1);
    expect(annulments()[0]).toMatchObject({ basis: "cupo_gap", amount: 71_300, annulled_on: "2026-09-20" });
  });

  it("writes nothing when two unlisted charges have the gap's amount", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
    const a = insertLine(sept, "2026-09-08", "VITEST UNO", 71_300);
    const b = insertLine(sept, "2026-09-09", "VITEST DOS", 71_300);
    noCloseFeed(
      [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-08", "VITEST UNO", 71_300), listingLine("2026-09-09", "VITEST DOS", 71_300)],
      AUG_CLP + 10_000 + 142_600,
      "2026-09-20T01:00:00.000Z"
    );
    // The bank stopped counting one of them; the listing lost both rows.
    const second = noCloseFeed([listingLine("2026-09-03", "VITEST TIENDA", 10_000)], AUG_CLP + 10_000 + 71_300, "2026-09-20T12:00:00.000Z");
    expect(second.cupo_gap.find((g) => g.currency === "clp")).toMatchObject({ delta: 71_300, candidates: 2, outcome: "ambiguous" });
    expect(lineExists(a) && lineExists(b)).toBe(true);
    expect(annulments()).toEqual([]);
  });

  /** A line written from a store receipt before the bank counts the purchase: its flow and arrival stamp. */
  function receiptLine(sept: number, iso: string, clp: number) {
    const id = insertLine(sept, iso, "EXPRESS VITEST, SANTIAGO", clp);
    recordCardLineFlowFirstSeen(id, iso);
    const flow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(id) as { flow_id: number }).flow_id;
    const arrival = flowArrival(flow);
    expect(arrival.kind).toBe("stamped");
    return { id, flow, arrival };
  }

  const linesOfAmount = (clp: number) =>
    db
      .prepare(
        `SELECT l.id, l.merchant, l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = ?`
      )
      .all(accountId, clp) as { id: number; merchant: string; flow_id: number }[];

  for (const proved of [true, false]) {
    const residual = proved ? 0 : 120;
    const how = proved ? "proved by the cupo identity: restated in place" : "unproved: folded by the cupo gap, its arrival kept";

    it(`a receipt's line the bank lists under the acquirer's name stays the purchase the app first saw (${how})`, () => {
      const sept = bucket();
      insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
      noCloseFeed([listingLine("2026-09-03", "VITEST TIENDA", 10_000)], AUG_CLP + 10_000, "2026-09-20T01:00:00.000Z", residual);
      const receipt = receiptLine(sept, "2026-09-19", 21_096);

      const second = noCloseFeed(
        [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-19", "SUPERMERCADO PLAZA VITEST LTDA.", 21_096)],
        AUG_CLP + 10_000 + 21_096,
        "2026-09-20T12:00:00.000Z",
        residual
      );
      const kept = linesOfAmount(21_096);
      expect(kept.map((l) => l.merchant)).toEqual(["SUPERMERCADO PLAZA VITEST LTDA."]);
      expect(flowArrival(kept[0]!.flow_id)).toEqual(receipt.arrival);
      if (proved) {
        // The planner's cross-name pass: the receipt's line takes the bank's wording, its id and flow kept.
        expect(kept[0]).toMatchObject({ id: receipt.id, flow_id: receipt.flow });
        expect(second.listing_plan?.restated).toEqual([expect.objectContaining({ line_id: receipt.id, rule: "restatement" })]);
        expect(second.cupo_gap).toEqual([]);
        expect(second.cupo_identity.find((c) => c.currency === "clp")).toMatchObject({ holds: true, fault: false, diff_after: 0 });
      } else {
        // No merchant link and no proof: the row is written beside it (reported), then the cupo gap
        // folds the receipt's line into the bank's, the earlier arrival winning.
        expect(second.listing_plan?.unproved_same_amount).toEqual([{ row_key: expect.any(String), line_ids: [receipt.id] }]);
        expect(second.cupo_gap.find((g) => g.currency === "clp")).toMatchObject({ delta: 21_096, candidates: 1, outcome: "restatement_folded" });
        expect(lineExists(receipt.id)).toBe(false);
      }
      expect(annulments()).toEqual([]);
    });

    it(`a receipt's line stays the purchase when the shop has an earlier purchase at another amount in the listing (${how})`, () => {
      const sept = bucket();
      insertLine(sept, "2026-09-03", "VITEST TIENDA", 10_000);
      // An earlier purchase at the same shop, on file for days (its line predates the import below).
      const earlier = insertLine(sept, "2026-09-16", "EXPRESS VITEST, SANTIAGO", 9_000);
      noCloseFeed(
        [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-16", "EXPRESS VITEST, SANTIAGO", 9_000)],
        AUG_CLP + 10_000 + 9_000,
        "2026-09-20T01:00:00.000Z",
        residual
      );
      const receipt = receiptLine(sept, "2026-09-19", 17_000);
      const stampsBefore = (db.prepare(`SELECT COUNT(*) AS n FROM flow_first_seen`).get() as { n: number }).n;

      const second = noCloseFeed(
        [
          listingLine("2026-09-03", "VITEST TIENDA", 10_000),
          listingLine("2026-09-16", "EXPRESS VITEST, SANTIAGO", 9_000),
          listingLine("2026-09-19", "SUPERMERCADO PLAZA VITEST LTDA.", 17_000),
        ],
        AUG_CLP + 10_000 + 9_000 + 17_000,
        "2026-09-20T12:00:00.000Z",
        residual
      );
      expect(lineExists(earlier)).toBe(true);
      const kept = linesOfAmount(17_000);
      expect(kept.map((l) => l.merchant)).toEqual(["SUPERMERCADO PLAZA VITEST LTDA."]);
      expect(flowArrival(kept[0]!.flow_id)).toEqual(receipt.arrival);
      if (proved) {
        expect(kept[0]).toMatchObject({ id: receipt.id, flow_id: receipt.flow });
        // No new arrival: the purchase is the receipt's line.
        expect((db.prepare(`SELECT COUNT(*) AS n FROM flow_first_seen`).get() as { n: number }).n).toBe(stampsBefore);
        expect(second.inserted).toBe(0);
      } else {
        expect(second.cupo_gap.find((g) => g.currency === "clp")).toMatchObject({ delta: 17_000, candidates: 1, outcome: "restatement_folded" });
      }
      expect(annulments()).toEqual([]);
    });
  }

  // ── a listing that shows the purchase again ──────────────────────────────────────────────────

  it("undoes an annulment when the listing shows the purchase again", () => {
    const sept = bucket();
    const voided = insertLine(sept, "2026-09-10", "VITEST VOIDED STORE", 71_300);
    feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)] });
    expect(annulments()).toHaveLength(1);
    expect(lineExists(voided)).toBe(false);

    const again = feed({
      lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-10", "VITEST VOIDED STORE", 71_300)],
      observedAt: "2026-09-20T12:00:00.000Z",
    });
    expect(again.relisted_annulments.map((r) => r.amount)).toEqual([71_300]);
    expect(annulments()).toEqual([]);
    const back = db
      .prepare(
        `SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND l.merchant = 'VITEST VOIDED STORE'`
      )
      .all(accountId);
    expect(back).toHaveLength(1);
  });

  const flowOfLine = (id: number): number =>
    (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(id) as { flow_id: number }).flow_id;

  it("a purchase re-listed a day later under a cut name is one line on the annulment's flow", () => {
    const sept = bucket();
    const voided = insertLine(sept, "2026-09-10", "VITEST RELISTED STORE", 71_300);
    recordCardLineFlowFirstSeen(voided, "2026-09-10");
    setFlowNote(accountId, resolveCcExpensePurchaseKey(voided), "vitest: the user's note");
    const flow = flowOfLine(voided);
    const arrival = flowArrival(flow);
    expect(arrival.kind).toBe("stamped");
    feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)] });
    expect(annulments()[0]!.flow_id).toBe(flow);

    // The bank re-authorizes it: listed a day later, the merchant cut at 15 characters (another key).
    vi.setSystemTime(new Date("2026-09-21T15:00:00Z"));
    const again = feed({
      lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-11", "VITEST RELISTED", 71_300)],
      observedAt: "2026-09-21T12:00:00.000Z",
    });
    expect(annulments()).toEqual([]);
    const back = db
      .prepare(
        `SELECT l.id, l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = 71300`
      )
      .all(accountId) as { id: number; flow_id: number }[];
    expect(back).toHaveLength(1);
    expect(again.relisted_annulments.map((r) => [r.outcome, r.row_id])).toEqual([["line", back[0]!.id]]);
    expect(back[0]!.flow_id).toBe(flow);
    expect(getFlowNote(accountId, resolveCcExpensePurchaseKey(back[0]!.id))).toBe("vitest: the user's note");
    expect(flowArrival(flow)).toEqual(arrival);
  });

  it("a line with nothing filed on it keeps its flow and arrival through its annulment, and the billed line takes them", () => {
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const sept = bucket();
    const was = insertLine(sept, "2026-09-06", "VITEST BARE", 4_000);
    recordCardLineFlowFirstSeen(was, "2026-09-06");
    const flow = flowOfLine(was);
    const arrival = flowArrival(flow);
    expect(arrival.kind).toBe("stamped");
    const { plan, annulled } = annulOpenBucketLines(accountId, [was], { annulledOn: "2026-09-12", basis: "feed_drop", evidence: "vitest" });
    applyLinePlan(accountId, "vitest annul", plan);
    // The annulment holds the flow: retired with the line, not deleted.
    expect(annulments()[0]!.flow_id).toBe(flow);
    expect(flowArrival(flow)).toEqual(arrival);

    const stmt = septemberStatement();
    const written = insertLine(stmt, "2026-09-07", "VITEST BARE", 4_000);
    recordCardLineFlowFirstSeen(written, "2026-09-26"); // the statement's line, seen at the close
    const { result, lineId } = importStatementOnFile(accountId, [stmt]);
    expect(result.keep_rows.annulments_billed).toEqual([annulled[0]!.id]);
    expect(flowOfLine(lineId(written))).toBe(flow);
    expect(flowArrival(flow)).toEqual(arrival);
  });

  it("a purchase re-listed as a cuota plan's purchase hands the plan the annulment's flow", () => {
    const sept = bucket();
    const voided = insertLine(sept, "2026-09-10", "VITEST CUOTAS STORE", 90_000);
    recordCardLineFlowFirstSeen(voided, "2026-09-10");
    setFlowNote(accountId, resolveCcExpensePurchaseKey(voided), "vitest: bought in cuotas");
    const flow = flowOfLine(voided);
    const arrival = flowArrival(flow);
    feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)] });
    expect(annulments()).toHaveLength(1);
    // The bank re-bills it as a cuota purchase: a plan is on file, so its listing row is skipped.
    const planId = Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
           VALUES (?, ?, 'vitest-annul-plan', '2026-09-10', 90000, 'clp', 3, 'VITEST CUOTAS STORE', 'manual')`
        )
        .run(accountId, CARD_GROUP).lastInsertRowid
    );
    recordPlanFlowFirstSeen(planId); // a plan written new arrives now
    vi.setSystemTime(new Date("2026-09-21T15:00:00Z"));
    const again = feed({
      lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-10", "VITEST CUOTAS STORE", 90_000)],
      observedAt: "2026-09-21T12:00:00.000Z",
    });
    expect(again.relisted_annulments.map((r) => [r.outcome, r.row_id])).toEqual([["plan", planId]]);
    expect(annulments()).toEqual([]);
    const plan = db.prepare(`SELECT id, source, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, cuotas_totales, merchant FROM cc_installment_purchases WHERE id = ?`).get(planId) as Parameters<typeof planExpenseKey>[1];
    const planKey = planExpenseKey(accountId, plan)!;
    expect(getFlowNote(accountId, planKey)).toBe("vitest: bought in cuotas");
    expect(flowArrival(flowIdForKey(planKey)!)).toEqual(arrival);
  });

  // ── a dropped purchase listed again under another name ────────────────────────────────────────

  const kept = () => listingLine("2026-09-03", "VITEST TIENDA", 10_000);
  /** A purchase of 10 Sep the listing of 19 Sep drops; `beside`: rows that listing shows for the first time. */
  function dropped(beside: ReturnType<typeof listingLine>[] = [], sept = bucket()) {
    const line = insertLine(sept, "2026-09-10", "VITEST VOIDED STORE", 71_300);
    recordCardLineFlowFirstSeen(line, "2026-09-10");
    setFlowNote(accountId, resolveCcExpensePurchaseKey(line), "vitest: the first name");
    const flow = flowOfLine(line);
    return { flow, arrival: flowArrival(flow), result: feed({ lines: [kept(), ...beside] }) };
  }
  const relistKey = () => cardRelistTieKey(accountId);
  const later = (lines: ReturnType<typeof listingLine>[], day = "2026-09-22") => {
    vi.setSystemTime(new Date(`${day}T15:00:00Z`));
    return feed({ lines: [kept(), ...lines], observedAt: `${day}T12:00:00.000Z` });
  };
  const lineNamed = (merchant: string) =>
    db.prepare(`SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant = ?`).get(accountId, merchant) as { id: number };

  it("a purchase re-listed days later under another name, dated the day it was dropped, is that purchase", () => {
    const { arrival } = dropped();
    expect(annulments()).toHaveLength(1);
    const again = later([listingLine("2026-09-19", "OTRO NOMBRE SPA", 71_300)]);
    const line = lineNamed("OTRO NOMBRE SPA").id;
    expect(again.relisted_annulments.map((r) => [r.outcome, r.row_id])).toEqual([["line", line]]);
    expect(annulledOwedAtYmd(accountId, "2026-09-12").size).toBe(0);
    expect(annulments()).toEqual([]);
    expect(flowArrival(flowOfLine(line))).toEqual(arrival);
    expect(getFlowNote(accountId, resolveCcExpensePurchaseKey(line))).toBe("vitest: the first name");
    // The same listing again changes nothing.
    expect(later([listingLine("2026-09-19", "OTRO NOMBRE SPA", 71_300)], "2026-09-23").relisted_annulments).toEqual([]);
  });

  it("so is one the listing that dropped it already shows", () => {
    const { result } = dropped([listingLine("2026-09-19", "OTRO NOMBRE SPA", 71_300)]);
    expect(annulments()).toEqual([]);
    expect(lineNamed("OTRO NOMBRE SPA").id).toBeGreaterThan(0);
    expect(result.relisted_annulments.map((r) => r.outcome)).toEqual(["line"]);
  });

  it("a charge of another day or amount, or one on file before the drop, is another purchase", () => {
    const sept = bucket();
    const beside = insertLine(sept, "2026-09-19", "OTRO NOMBRE SPA", 71_300);
    recordCardLineFlowFirstSeen(beside, "2026-09-19");
    dropped([listingLine("2026-09-19", "OTRO NOMBRE SPA", 71_300)], sept);
    later([listingLine("2026-09-19", "OTRO NOMBRE SPA", 71_300), listingLine("2026-09-21", "TERCER NOMBRE", 71_300), listingLine("2026-09-19", "CUARTO NOMBRE", 71_301)]);
    expect(annulments()).toHaveLength(1);
    expect(openAppMessageKeys(relistKey())).toEqual([]);
  });

  it("asks while two new charges may be it, and settles once one is left", () => {
    dropped();
    const two = [listingLine("2026-09-19", "OTRO NOMBRE SPA", 71_300), listingLine("2026-09-19", "TERCER NOMBRE", 71_300)];
    expect(later(two).relisted_annulments).toEqual([]);
    expect(annulments()).toHaveLength(1);
    expect(openAppMessageKeys(relistKey())).toEqual([relistKey()]);
    recheckCardPaymentTies();
    expect(openAppMessageKeys(relistKey())).toEqual([relistKey()]);
    later([two[0]!], "2026-09-23");
    expect(annulments().filter((a) => a.merchant === "VITEST VOIDED STORE")).toEqual([]);
    expect(openAppMessageKeys(relistKey())).toEqual([]);
  });

  it("a plan whose total is the dropped amount is it", () => {
    dropped();
    const planId = Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
           VALUES (?, ?, 'vitest-relist-plan', '2026-09-19', 71300, 'clp', 3, 'OTRO NOMBRE SPA', 'manual')`
        )
        .run(accountId, CARD_GROUP).lastInsertRowid
    );
    recordPlanFlowFirstSeen(planId);
    expect(later([]).relisted_annulments.map((r) => [r.outcome, r.row_id])).toEqual([["plan", planId]]);
    expect(annulments()).toEqual([]);
    const plan = listPlansForLineMatching(accountId).find((p) => p.id === planId)!;
    expect(getFlowNote(accountId, planExpenseKey(accountId, plan)!)).toBe("vitest: the first name");
  });

  it("a statement that bills it under the other name settles it too", () => {
    dropped();
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const stmt = septemberStatement();
    insertLine(stmt, "2026-09-03", "VITEST TIENDA", 10_000);
    const billed = insertLine(stmt, "2026-09-19", "OTRO NOMBRE SPA", 71_300);
    const { lineId } = importStatementOnFile(accountId, [stmt]);
    expect(annulments()).toEqual([]);
    expect(getFlowNote(accountId, resolveCcExpensePurchaseKey(lineId(billed)))).toBe("vitest: the first name");
  });

  /** The purchase listed on 12 Sep by its own name (with `beside`), and gone from the listing of 19 Sep. */
  function listedThenDropped(beside: ReturnType<typeof listingLine>[] = [], atDrop: ReturnType<typeof listingLine>[] = [], file?: (key: string) => void) {
    bucket();
    vi.setSystemTime(new Date("2026-09-12T15:00:00Z"));
    feed({ lines: [kept(), own(), ...beside], observedAt: "2026-09-12T12:00:00.000Z" });
    const line = lineNamed("VITEST VOIDED STORE").id;
    const flow = flowOfLine(line);
    file?.(resolveCcExpensePurchaseKey(line));
    vi.setSystemTime(new Date("2026-09-19T15:00:00Z"));
    return { flow, result: feed({ lines: [kept(), ...atDrop], observedAt: "2026-09-19T12:00:00.000Z" }) };
  }
  const own = () => listingLine("2026-09-10", "VITEST VOIDED STORE", 71_300);
  const other = (day: string, merchant = "OTRO NOMBRE SPA") => listingLine(day, merchant, 71_300);

  it("the bank dropped it on any day between the last listing that showed it and the first without it", () => {
    listedThenDropped();
    expect(annulments()).toHaveLength(1);
    const again = later([other("2026-09-15")]);
    expect(again.relisted_annulments.map((r) => r.outcome)).toEqual(["line"]);
    expect(annulments()).toEqual([]);
  });

  it("a charge of those days that was listed beside it, or one dated outside them, is another", () => {
    listedThenDropped([other("2026-09-12")], [other("2026-09-12")]);
    later([other("2026-09-12"), other("2026-09-11", "TERCER NOMBRE"), other("2026-09-20", "CUARTO NOMBRE")]);
    expect(annulments()).toHaveLength(1);
    expect(openAppMessageKeys(relistKey())).toEqual([]);
  });

  it("one charge two drops could claim is nobody's, and is asked", () => {
    listedThenDropped();
    db.prepare(
      `INSERT INTO cc_annulled_purchases (account_id, currency, amount_minor, merchant, purchase_date, annulled_on, basis, evidence, dropped_after_seq, last_listed_on, flow_id)
       SELECT account_id, currency, amount_minor, 'VITEST OTHER VOID', purchase_date, annulled_on, basis, evidence, dropped_after_seq, last_listed_on, ? FROM cc_annulled_purchases WHERE account_id = ?`
    ).run(Number(db.prepare(`INSERT INTO flows (kind, occurred_on, amount_minor, currency, from_account_id, to_party_id) SELECT kind, occurred_on, amount_minor, currency, from_account_id, to_party_id FROM flows WHERE id = (SELECT MAX(flow_id) FROM cc_annulled_purchases)`).run().lastInsertRowid), accountId);
    expect(later([other("2026-09-15")]).relisted_annulments).toEqual([]);
    expect(annulments()).toHaveLength(2);
    expect(openAppMessageKeys(relistKey())).toEqual([relistKey()]);
  });

  it("are two again, each with what was filed on it, when the purchase is listed under its own name after all", () => {
    listedThenDropped([], [], (key) => setFlowNote(accountId, key, "vitest: the dropped one's"));
    later([other("2026-09-15")]);
    const row = () => resolveCcExpensePurchaseKey(lineNamed("OTRO NOMBRE SPA").id);
    expect(getFlowNote(accountId, row())).toBe("vitest: the dropped one's");
    const both = [other("2026-09-15"), own()];
    later(both, "2026-09-24");
    const back = lineNamed("VITEST VOIDED STORE").id;
    expect(flowOfLine(back)).not.toBe(flowOfLine(lineNamed("OTRO NOMBRE SPA").id));
    expect(getFlowNote(accountId, resolveCcExpensePurchaseKey(back))).toBe("vitest: the dropped one's");
    expect(getFlowNote(accountId, row()) ?? null).toBeNull();
    expect(annulments()).toEqual([]);
    // The same listing again changes nothing.
    expect(later(both, "2026-09-25").relisted_annulments).toEqual([]);
    expect(getFlowNote(accountId, resolveCcExpensePurchaseKey(back))).toBe("vitest: the dropped one's");
  });

  it("a person's category on the dropped purchase stays over one the app gave the new row", () => {
    const { flow } = listedThenDropped();
    const [mine, theirs] = db.prepare(`SELECT id FROM cc_expense_categories ORDER BY id LIMIT 2`).pluck().all() as [number, number];
    const file = db.prepare(`INSERT INTO flow_categories (flow_id, account_id, category_id, set_by) VALUES (?, ?, ?, ?)`);
    file.run(flow, accountId, mine, "person");
    const sept = Number(db.prepare(`SELECT statement_id FROM cc_statement_lines WHERE id = ?`).pluck().get(lineNamed("VITEST TIENDA").id));
    const row = insertLine(sept, "2026-09-15", "OTRO NOMBRE SPA", 71_300);
    recordCardLineFlowFirstSeen(row, "2026-09-22");
    file.run(flowOfLine(row), accountId, theirs, "automatic");
    later([other("2026-09-15")]);
    expect(annulments()).toEqual([]);
    expect(db.prepare(`SELECT category_id, set_by FROM flow_categories WHERE flow_id = ?`).all(flowOfLine(lineNamed("OTRO NOMBRE SPA").id))).toEqual([{ category_id: mine, set_by: "person" }]);
  });

  it("identical re-listed twins settle identical annulments in order: interchangeable, not ambiguous", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-10", "VITEST TWIN STANDING", 6_000);
    insertLine(sept, "2026-09-10", "VITEST TWIN STANDING", 6_000, false);
    feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)] });
    expect(annulments()).toHaveLength(2);
    // Both are listed again: two identical rows, two identical annulments — each row's new line
    // takes one annulment's flow, in order (the listing line planner's twin rule).
    const again = feed({
      lines: [
        listingLine("2026-09-03", "VITEST TIENDA", 10_000),
        listingLine("2026-09-10", "VITEST TWIN STANDING", 6_000),
        listingLine("2026-09-10", "VITEST TWIN STANDING", 6_000),
      ],
      observedAt: "2026-09-20T12:00:00.000Z",
    });
    expect(again.relisted_annulments.map((r) => r.outcome)).toEqual(["line", "line"]);
    expect(new Set(again.relisted_annulments.map((r) => r.row_id)).size).toBe(2);
    expect(annulments()).toEqual([]);
  });

  it("a re-listing whose written line a later pass removed leaves the annulment standing, never a throw", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-10", "VITEST GONE LINE", 6_000);
    feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)] });
    const [annulment] = annulments();
    expect(annulment).toBeDefined();
    // The planner wrote the row on a line, which a bucket pass of the same write then removed.
    const goneLineId = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM cc_statement_lines`).get() as { id: number }).id + 1_000;
    const settled = settleRelistedAnnulments(
      accountId,
      [{ annulment: annulment!, feedLine: webLine("2026-09-10", "VITEST GONE LINE", 6_000) }],
      () => goneLineId
    );
    expect(settled).toEqual([
      expect.objectContaining({ annulled_purchase_id: annulment!.id, outcome: "left_standing", row_id: null, reason: expect.stringContaining(`line ${goneLineId}`) }),
    ]);
    expect(annulments().map((a) => a.id)).toEqual([annulment!.id]);
  });

  it("a re-listing a plan and no line stands for leaves the annulment standing when two plans fit", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-10", "VITEST TWIN STANDING", 6_000);
    feed({ lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000)] });
    expect(annulments()).toHaveLength(1);
    // Two plans of the purchase's facts: the row is skipped as one plan's purchase (the planner's),
    // and the annulment, which either plan could take, stays standing with its flow.
    for (const n of [1, 2]) {
      db.prepare(
        `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
         VALUES (?, ?, ?, '2026-09-10', 6000, 'clp', 2, 'VITEST TWIN STANDING', 'manual')`
      ).run(accountId, CARD_GROUP, `vitest-annul-standing-${n}`);
    }
    const again = feed({
      lines: [listingLine("2026-09-03", "VITEST TIENDA", 10_000), listingLine("2026-09-10", "VITEST TWIN STANDING", 6_000)],
      observedAt: "2026-09-20T12:00:00.000Z",
    });
    expect(again.relisted_annulments.map((r) => r.outcome)).toEqual(["left_standing"]);
    expect(annulments().map((a) => a.flow_id != null)).toEqual([true]);
  });

  it("a standing annulment's flow is no earlier incarnation of another line's document", () => {
    const sept = bucket();
    const voided = insertLine(sept, "2026-09-10", "VITEST KEPT VOID", 3_000);
    const flow = flowOfLine(voided);
    const { plan } = annulOpenBucketLines(accountId, [voided], { annulledOn: "2026-09-12", basis: "feed_drop", evidence: "vitest" });
    applyLinePlan(accountId, "vitest annul", plan);
    const doc = (db.prepare(`SELECT retired_document_key AS k FROM flows WHERE id = ?`).get(flow) as { k: string | null }).k;
    expect(doc).not.toBeNull();
    // The write dropped the bucket it emptied.
    const other = insertLine(bucket(), "2026-09-11", "VITEST OTHER", 3_000);
    expect(foldRetiredFlowOfDocumentInto(flowOfLine(other), "cc_statement_lines", accountId, doc)).toBeNull();
    expect(annulments()[0]!.flow_id).toBe(flow);
  });

  it("a billed annulment keeps the older arrival of what its billed key folds in", () => {
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const sept = bucket();
    const was = insertLine(sept, "2026-09-06", "VITEST HOLDER", 4_500);
    recordCardLineFlowFirstSeen(was, "2026-09-06");
    const { plan, annulled } = annulOpenBucketLines(accountId, [was], { annulledOn: "2026-09-12", basis: "feed_drop", evidence: "vitest" });
    applyLinePlan(accountId, "vitest annul", plan);
    const stmt = septemberStatement();
    const written = insertLine(stmt, "2026-09-07", "VITEST HOLDER", 4_500);
    // The billed key's holder: a flow on file before the stamps (keyed, unstamped).
    const holder = ensureFlowForKey(resolveCcExpensePurchaseKey(written));
    db.prepare(`DELETE FROM flow_first_seen WHERE flow_id = ?`).run(holder);
    expect(flowArrival(holder).kind).toBe("before_stamps");
    const { result, lineId } = importStatementOnFile(accountId, [stmt]);
    expect(result.keep_rows.annulments_billed).toEqual([annulled[0]!.id]);
    expect(flowOfLine(lineId(written))).toBe(annulled[0]!.flow_id);
    expect(flowArrival(annulled[0]!.flow_id!)).toEqual({ kind: "before_stamps" });
  });

  it("does not let a still-listed twin undo its voided sibling's annulment", () => {
    const sept = bucket();
    insertLine(sept, "2026-09-10", "VITEST TWIN", 5_000);
    const gone = insertLine(sept, "2026-09-10", "VITEST TWIN", 5_000, false);
    feed({ lines: [listingLine("2026-09-10", "VITEST TWIN", 5_000)] });
    expect(lineExists(gone)).toBe(false);
    expect(annulments()).toHaveLength(1);
    const next = feed({ lines: [listingLine("2026-09-10", "VITEST TWIN", 5_000)], observedAt: "2026-09-20T12:00:00.000Z" });
    expect(next.relisted_annulments).toEqual([]);
    expect(annulments()).toHaveLength(1);
  });

  // ── the statement close ──────────────────────────────────────────────────────────────────────

  function septemberStatement(): number {
    return insertStatement({
      source: "vitest 2026-09-24 clp.pdf",
      date: "24/09/2026",
      from: "25/08/2026",
      to: "24/09/2026",
      currency: "clp",
      monto: 100_000,
      nextFrom: "24/09/2026",
      nextTo: "24/10/2026",
    });
  }

  it("annuls an unbilled bucket line at the close; a re-settled one becomes the statement's line", () => {
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const sept = bucket();
    const voided = insertLine(sept, "2026-09-04", "VITEST ANULADO", 20_000);
    const resettled = insertLine(sept, "2026-09-05", "VITEST AJUSTADO", 10_000);
    const stmt = septemberStatement();
    insertLine(stmt, "2026-09-05", "VITEST AJUSTADO", 10_500);
    const { result } = importStatementOnFile(accountId, [stmt]);
    expect(result.keep_rows.annulled).toEqual([voided]);
    expect(result.keep_rows.restated).toEqual([resettled]);
    expect(lineExists(voided)).toBe(false);
    expect(db.prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount FROM cc_statement_lines WHERE id = ?`).get(resettled)).toEqual({ amount: 10_500 });
    expect(annulments()).toHaveLength(1);
    expect(annulments()[0]).toMatchObject({ merchant: "VITEST ANULADO", basis: "statement_close", annulled_on: "2026-09-24", purchase_date: "2026-09-04" });
  });

  it("removes an annulment the statement bills after all, and folds its flow", () => {
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const sept = bucket();
    const was = insertLine(sept, "2026-09-06", "VITEST FACTURADO", 5_000);
    overrideCategory(was);
    const { plan, annulled } = annulOpenBucketLines(accountId, [was], { annulledOn: "2026-09-12", basis: "feed_drop", evidence: "vitest" });
    applyLinePlan(accountId, "vitest annul", plan);
    expect(annulled[0]!.flow_id).not.toBeNull();
    const stmt = septemberStatement();
    const written = insertLine(stmt, "2026-09-07", "VITEST FACTURADO", 5_000); // another day: another key, another flow
    const { result, lineId } = importStatementOnFile(accountId, [stmt]);
    expect(result.keep_rows.annulments_billed).toEqual([annulled[0]!.id]);
    expect(annulments()).toEqual([]);
    // The user's flow now answers for the billed line.
    const billedFlow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(lineId(written)) as { flow_id: number }).flow_id;
    expect(billedFlow).toBe(annulled[0]!.flow_id);
  });

  it("keeps the purchase and drops the synthetic refund when the bank refunds it with a credit line", () => {
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const sept = bucket();
    const was = insertLine(sept, "2026-09-06", "VITEST REEMBOLSADO", 7_000);
    const { plan, annulled } = annulOpenBucketLines(accountId, [was], { annulledOn: "2026-09-12", basis: "feed_drop", evidence: "vitest" });
    applyLinePlan(accountId, "vitest annul", plan);
    const stmt = septemberStatement();
    insertLine(stmt, "2026-09-15", "VITEST REEMBOLSADO", -7_000);
    const { result } = importStatementOnFile(accountId, [stmt]);
    expect(result.keep_rows.annulments_credited).toEqual([annulled[0]!.id]);
    expect(annulments()[0]).toMatchObject({ bank_credit: 1, annulled_on: "2026-09-15" });
    // The annulled walk holds the purchase leg until the credit's day (annulled_on), then drops it.
    expect([...annulledOwedAtYmd(accountId, "2026-09-06")]).toEqual([["clp", 7_000]]);
    expect(annulledOwedAtYmd(accountId, "2026-09-15").size).toBe(0);
  });
});
