import { resettleCardBankCupo } from "./ccBankCupoConditions.js";
import { minorAmountSql } from "./moneySql.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardUnbilledMovementsKind, EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalStatement } from "nw-tracker-contracts";
import { bankDifferenceConditionKey } from "./bankDifferenceNotices.js";
import { db } from "./db.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { insertLines } from "./cards/lineWrites.js";
import { learnCardContract } from "./cards/documentAccount.js";
import { runIngestTask } from "./ingestTasks.js";
import { toMinorIn } from "./displayUnits.js";
import { bankCupoRowsFromListing } from "./santanderBankCupo.js";
import { importStatementDocumentsReplacing } from "./test/statementOnFile.js";
import { applyListing, balanceRow, listing, listingCard, listingLine } from "./test/cardListingPayloads.js";
import { ccOwedByCurrency, owedFrameStream } from "./ccOwedByCurrency.js";
import {
  installmentRemainderAfterFacturacion,
  installmentRemainingByCalendarMonth,
  splitPrincipalIntoCuotaAmounts,
} from "./ccInstallmentLedgerDb.js";
import {
  formatBankCupoReport,
  judgeBankCupo,
  judgeLatestBankCupoCapture,
  type BankCupoSnapshot,
} from "./ccBankCupoCheck.js";

/**
 * Synthetic Santander card on 2026-10-02: August closed by its statements, September by the
 * feed's SALDO INICIAL (24/09), two plans with nothing billed yet — one bought in the September
 * cycle, one in the open cycle but in calendar October — and one feed row per currency.
 */
const LAST4 = "9933";
const OTHER_LAST4 = "9944";
const BANK_ACCOUNT = "800099990033";
const CARD_GROUP = "santander";

function cupoRow(currency: "clp" | "usd", total: number, used: number, opts?: { last4?: string; available?: number }) {
  return balanceRow(BANK_ACCOUNT, opts?.last4 ?? LAST4, currency, total, used, opts?.available ?? total - used);
}

// What the bank would say for the fixture: SALDO INICIAL + unbilled cuotas + feed rows.
const BANK_CLP_USED = 1_500_000 + 300_000 + 100_000 + 20_000;
const BANK_USD_USED = 900 + 12.34;

describe("bank cupo check", () => {
  let accountId = 0;
  let otherAccountId = 0;

  function insertStatement(currency: "clp" | "usd", monto: number): void {
    db.prepare(
      `INSERT INTO cc_statements (
         account_id, card_group, source_pdf, statement_date, period_from, period_to,
         card_last4, layout, currency, monto_facturado_minor, next_period_from, next_period_to
       ) VALUES (?, ?, ?, '25/08/2026', '23/07/2026', '25/08/2026', ?, 'compact', ?, ?, ?, ?)`
    ).run(
      accountId,
      CARD_GROUP,
      `vitest bank cupo 2026-08-25 ${currency}.pdf`,
      LAST4,
      currency,
      toMinorIn(monto, currency),
      currency === "clp" ? "25/08/2026" : null,
      currency === "clp" ? "24/09/2026" : null
    );
  }

  function insertPlan(purchaseIso: string, total: number, cuotas: number, firstDue: string): void {
    db.prepare(
      `INSERT INTO cc_installment_purchases (
         account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales,
         merchant, source, first_due_month
       ) VALUES (?, ?, ?, ?, ?, 'clp', ?, ?, 'manual', ?)`
    ).run(accountId, CARD_GROUP, `vitest-bank-cupo-${purchaseIso}`, purchaseIso, toMinorIn(total, "clp"), cuotas, `VITEST PLAN ${purchaseIso}`, firstDue);
  }

  /** The fixture's listing: one line per currency, the 24/09 close; `balances` as the feeder reports them. */
  function feed(balances?: Parameters<typeof listing>[1], extraLines: ReturnType<typeof listingLine>[] = []) {
    return listing(
      [
        listingCard(
          BANK_ACCOUNT,
          [
            listingLine("2026-09-25", "VITEST TIENDA", 20_000),
            listingLine("2026-09-26", "VITEST APP", 12.34, { currency: "usd" }),
            ...extraLines,
          ],
          { date: "2026-09-24", clp: 1_500_000, usd: 900 }
        ),
      ],
      balances
    );
  }

  function cupos(clpUsed = BANK_CLP_USED, usdUsed = BANK_USD_USED, observedAt = "2026-10-02T00:59:40.000Z") {
    return {
      status: "observed" as const,
      observed_at: observedAt,
      rows: [cupoRow("clp", 5_000_000, clpUsed), cupoRow("usd", 5_000, usdUsed)],
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T15:00:00Z")); // 12:00 Chile, eight days after the close
    const bucket = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    const insertMaster = (last4: string): number => {
      const importKey = `credit_card_master|santander|vitest-bank-cupo-${last4}`;
      const id = Number(
        db
          .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`)
          .run(bucket.id, `Vitest · bank cupo ${last4}`, importKey, importKey).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
         VALUES (?, 21, 20, ?, 'santander')`
      ).run(id, last4);
      return id;
    };
    accountId = insertMaster(LAST4);
    otherAccountId = insertMaster(OTHER_LAST4);
    insertStatement("clp", 2_000_000);
    insertStatement("usd", 400);
    insertPlan("2026-09-05", 300_000, 3, "2026-10");
    insertPlan("2026-10-01", 100_000, 2, "2026-11");
    learnCardContract({ issuer: "santander", number: BANK_ACCOUNT }, LAST4);
  });

  afterEach(() => {
    vi.useRealTimers();
    db.prepare(`DELETE FROM cc_bank_cupo_captures WHERE source_file LIKE 'card-movements-vitest-%'`).run();
    for (const id of [accountId, otherAccountId]) {
      db.prepare(
        `DELETE FROM cc_installment_payments WHERE purchase_id IN (SELECT id FROM cc_installment_purchases WHERE account_id = ?)`
      ).run(id);
      db.prepare(`DELETE FROM cc_installment_purchases WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM import_batches WHERE raw_text LIKE ?`).run(`%"account_id":${id},%`);
      db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    }
  });

  it("routes each reported balance to its card master", () => {
    const [clp, usd] = bankCupoRowsFromListing([cupoRow("clp", 5_000_000, 1_234_567), cupoRow("usd", 5_000, 912.34)]);
    expect(clp).toMatchObject({ account_id: accountId, currency: "clp", plastic_last4: LAST4, cupo_total: 5_000_000, cupo_utilizado: 1_234_567, cupo_disponible: 3_765_433 });
    expect(usd).toMatchObject({ currency: "usd", cupo_total: 5_000, cupo_utilizado: 912.34, cupo_disponible: 4_087.66 });
  });

  it("throws on a plastic routed elsewhere and on two rows for one card and currency", () => {
    expect(() => bankCupoRowsFromListing([cupoRow("clp", 5_000_000, 0, { last4: OTHER_LAST4 })])).toThrow(
      /routes to card master \d+ but plastic ·9944 to \d+/
    );
    expect(() => bankCupoRowsFromListing([cupoRow("clp", 1, 0), cupoRow("clp", 1, 0)])).toThrow(/two clp rows/);
  });

  it("refuses a balance that breaks limit = used + available (the contract's check)", () => {
    expect(
      cardUnbilledMovementsKind.payload.safeParse(
        feed({ status: "observed", observed_at: "2026-10-02T00:59:40.000Z", rows: [cupoRow("clp", 5_000_000, 1_234_567, { available: 3_000_000 })] })
      ).success
    ).toBe(false);
  });

  it("counts a plan bought in the open cycle whatever calendar month it was bought in", () => {
    expect(installmentRemainderAfterFacturacion(accountId, "2026-09", "2026-10-02", "clp")).toEqual({
      amount: 400_000,
      cuotas: 5,
    });
    // The calendar-month frame stops at September 30 and misses the October plan.
    expect(installmentRemainingByCalendarMonth(accountId, "clp").get("2026-09")).toBe(300_000);
    // Bounded by the close, it is the bank's «saldo capital cuotas» frame.
    expect(installmentRemainderAfterFacturacion(accountId, "2026-09", "2026-09-24", "clp").amount).toBe(300_000);
  });

  it("records the summary with the import and judges it against the app's owed per currency", () => {
    const result = applyListing(feed(cupos()), "card-movements-vitest-ok.json");
    expect(result.bank_cupo).toMatchObject({ status: "recorded", snapshots: 2, observed_at: "2026-10-02T00:59:40.000Z" });

    const owed = ccOwedByCurrency(accountId, "2026-10-02");
    expect(owed).toMatchObject({
      last_closed_billing_month: "2026-09",
      close_iso: "2026-09-24",
      frame_currency: "clp",
      streams: [
        { currency: "clp", facturado: 1_500_000, installment_remainder: 400_000, remaining_cuotas: 5, open_cycle_lines: 20_000, total: BANK_CLP_USED },
        { currency: "usd", facturado: 900, installment_remainder: 0, remaining_cuotas: 0, open_cycle_lines: 12.34, total: 912.34 },
      ],
    });

    const run = judgeLatestBankCupoCapture({ issuer: "santander" });
    expect(run.capture_error).toBeNull();
    expect(run.verdicts.map((v) => [v.snapshot.currency, v.status, v.diff, v.fresh])).toEqual([
      ["clp", "ok", 0, true],
      ["usd", "ok", 0, true],
    ]);

    // A second run on the same capture reports the stored verdicts, fresh no more.
    const again = judgeLatestBankCupoCapture({ issuer: "santander" });
    expect(again.capture?.already_checked).toBe(true);
    expect(again.verdicts.every((v) => !v.fresh)).toBe(true);
  });

  it("flags a card the app over-counts, then reports the recovery", () => {
    // The bank owes 3xx.xxx less than the app counts — a plan the bank never had.
    applyListing(feed(cupos(BANK_CLP_USED - 300_000)), "card-movements-vitest-1.json");
    const bad = judgeLatestBankCupoCapture({ issuer: "santander" });
    const clp = bad.verdicts.find((v) => v.snapshot.currency === "clp")!;
    expect(clp).toMatchObject({ status: "mismatch", diff: 300_000, tolerance: 0 });
    const report = formatBankCupoReport(bad.verdicts, () => "Vitest card");
    expect(report).toContain("CLP: bank $1.620.000 · app $1.920.000 · +$300.000 MISMATCH");
    expect(report).toContain("cuotas por facturar $400.000 (5)");
    expect(report).toContain("USD: bank US$912,34 · app US$912,34 · ±US$0,00 ok");

    applyListing(feed(cupos(BANK_CLP_USED, BANK_USD_USED, "2026-10-02T12:00:00.000Z")), "card-movements-vitest-2.json");
    const fixed = judgeLatestBankCupoCapture({ issuer: "santander" });
    expect(fixed.verdicts.every((v) => v.status === "ok")).toBe(true);
  });

  it("tolerates nothing: a peso or a cent apart is a mismatch", () => {
    applyListing(feed(cupos(BANK_CLP_USED - 1, BANK_USD_USED - 0.01)), "card-movements-vitest-round.json");
    const run = judgeLatestBankCupoCapture({ issuer: "santander" });
    expect(run.verdicts.map((v) => [v.snapshot.currency, v.status, v.diff, v.tolerance])).toEqual([
      ["clp", "mismatch", 1, 0],
      ["usd", "mismatch", 0.01, 0],
    ]);
  });

  it("counts each plan's printed principal less its billed cuotas, as the bank's saldo capital cuotas", () => {
    // Cuota 1 of each plan printed on the 25/08 statement (August billed, the rest not).
    const statementId = (
      db
        .prepare(`SELECT id FROM cc_statements WHERE account_id = ? AND currency = 'clp'`)
        .get(accountId) as { id: number }
    ).id;
    const plan = (key: string, iso: string, total: number, count: number, principal: number, cuota: number, rate: string): void => {
      const id = Number(
        db
          .prepare(
            `INSERT INTO cc_installment_purchases (
               account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source
             ) VALUES (?, ?, ?, ?, ?, 'clp', ?, ?, 'pdf')`
          )
          .run(accountId, CARD_GROUP, `vitest-bank-cupo-${key}`, iso, toMinorIn(total, "clp"), count, `VITEST ${key}`).lastInsertRowid
      );
      const rowId = `vitest-bank-cupo-${key}|1`;
      db.prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, cuota_amount_minor,
           installment_flag, nro_cuota_current, nro_cuota_total, interest_rate_text, parser_row_id)
         VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`
      ).run(statementId, `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`, `VITEST ${key}`, principal, cuota, count, rate, rowId);
      db.prepare(
        `INSERT INTO cc_installment_payments (purchase_id, pay_by_date, amount_minor, currency, cuota_current, cuota_total,
           parser_row_id, statement_date, statement_period_month)
         VALUES (?, '2026-09-10', ?, 'clp', 1, ?, ?, '25/08/2026', '2026-08')`
      ).run(id, toMinorIn(cuota, "clp"), count, rowId);
    };
    // Santander bills each cuota half up (120.006 / 12 = 10.000,5 → 10.001); the split rounded down
    // left 110.006 unbilled, a peso above the bank's 120.006 − 10.001.
    plan("santander-half-up", "2026-07-05", 120_006, 12, 120_006, 10_001, "0,00 %");
    // BCI stores «Total a pagar» = 18 × 1.000 = 18.000 but its principal is the printed 17.993:
    // summing the unbilled cuotas left 17.000, seven pesos above the bank's 17.993 − 1.000.
    plan("bci-total-a-pagar", "2026-07-06", 18_000, 18, 17_993, 1_000, "0,00% (T)");
    // 2,50 %: cuota 1 (40.000) carries 4.000 of interest, which is not principal.
    plan("interest", "2026-07-07", 120_000, 3, 108_000, 40_000, "2,50 %");

    const fixturePlans = 400_000;
    expect(installmentRemainderAfterFacturacion(accountId, "2026-08", "2026-10-02", "clp")).toEqual({
      amount: fixturePlans + (120_006 - 10_001) + (17_993 - 1_000) + (108_000 - 40_000 + 4_000),
      cuotas: 5 + 11 + 17 + 2,
    });

    // So the bank's figure is the app's to the peso.
    const owed = ccOwedByCurrency(accountId, "2026-10-02");
    const snapshot: BankCupoSnapshot = {
      id: 1,
      account_id: accountId,
      currency: "clp",
      observed_at: "2026-10-02T00:59:40.000Z",
      plastic_last4: LAST4,
      cupo_total: 50_000_000,
      cupo_utilizado: owedFrameStream(owed).total,
      cupo_disponible: 50_000_000 - owedFrameStream(owed).total,
      feed_close_iso: null,
    };
    expect(judgeBankCupo(snapshot, owed)).toMatchObject({ status: "ok", diff: 0, tolerance: 0 });
  });

  it("splits Santander's unprinted cuotas half up, every other issuer's down", () => {
    expect(splitPrincipalIntoCuotaAmounts(120_006, 12, 0, "round_half_up_last_absorbs")).toEqual([
      ...Array(11).fill(10_001),
      9_995,
    ]);
    expect(splitPrincipalIntoCuotaAmounts(120_006, 12, 0)).toEqual([...Array(11).fill(10_000), 10_006]);
  });

  it("splits a dollar plan in cents: the same rules in the currency's smallest coin", () => {
    // 1.000,01 / 3 = 333,336… → 333,33 down (333,34 last) or 333,34 half up (333,33 last).
    expect(splitPrincipalIntoCuotaAmounts(1000.01, 3, 2)).toEqual([333.33, 333.33, 333.35]);
    expect(splitPrincipalIntoCuotaAmounts(1000.01, 3, 2, "round_half_up_last_absorbs")).toEqual([333.34, 333.34, 333.33]);
    // A total no cent divides evenly still adds back to the total, to the cent.
    const cuotas = splitPrincipalIntoCuotaAmounts(250.05, 12, 2);
    expect(cuotas.slice(0, 11)).toEqual(Array(11).fill(20.83));
    expect(cuotas[11]).toBe(20.92);
    expect(Math.round(cuotas.reduce((s, c) => s + c, 0) * 100)).toBe(25_005);
  });

  it("imports a row the listing shows twice as two charges, which the bank's cupo counts too", () => {
    // The feed is the whole unbilled list: two identical rows are two charges (a subscription
    // billed twice on one day), and the bank's utilizado counts both. Before 2026-10-11 the
    // second collapsed on the one-shot key and the check failed by exactly one charge.
    const twin = listingLine("2026-09-26", "VITEST APP", 12.34, { currency: "usd" });
    const ref = "card-movements-vitest-twins.json";
    const first = applyListing(feed(cupos(BANK_CLP_USED, BANK_USD_USED + 12.34), [twin]), ref);
    expect(first.accounts[0]).toMatchObject({ inserted: 3, skipped_duplicate: 0 });
    const usdLines = () =>
      (
        db
          .prepare(
            `SELECT l.dedupe_key FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
             WHERE s.account_id = ? AND l.currency = 'usd' AND ${minorAmountSql("l.amount_minor", "l.currency")} = 12.34 ORDER BY l.id`
          )
          .all(accountId) as { dedupe_key: string }[]
      ).map((r) => r.dedupe_key);
    const keys = usdLines();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(`${keys[0]}#dup1`);

    const run = judgeLatestBankCupoCapture({ issuer: "santander" });
    expect(run.verdicts.map((v) => [v.snapshot.currency, v.status, v.diff])).toEqual([
      ["clp", "ok", 0],
      ["usd", "ok", 0],
    ]);
    expect(run.verdicts.find((v) => v.snapshot.currency === "usd")!.app_owed).toBe(924.68);

    // The next night lists the same two rows again: nothing new, nothing dropped.
    const again = applyListing(feed(cupos(BANK_CLP_USED, BANK_USD_USED + 12.34, "2026-10-02T12:00:00.000Z"), [twin]), "card-movements-vitest-twins-2.json");
    expect(again.accounts[0]).toMatchObject({ inserted: 0, skipped_duplicate: 3 });
    expect(usdLines()).toEqual(keys);
    // A listing that shows the row once again is the bank dropping one: the mirror keeps that twin
    // as an annulled purchase (a same-day, same-merchant twin is no restatement), not a deletion.
    const dropped = applyListing(feed(cupos(BANK_CLP_USED, BANK_USD_USED, "2026-10-02T13:00:00.000Z")), "card-movements-vitest-twins-3.json");
    expect(dropped.accounts[0]?.mirror?.removed).toHaveLength(0);
    expect(dropped.accounts[0]?.mirror?.annulled).toHaveLength(1);
    expect(dropped.accounts[0]?.annulled[0]).toMatchObject({ basis: "feed_drop", amount_usd: 12.34 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_annulled_purchases WHERE account_id = ?`).get(accountId)).toEqual({ n: 1 });
    expect(usdLines()).toHaveLength(1);
    expect(judgeLatestBankCupoCapture({ issuer: "santander" }).verdicts.every((v) => v.status === "ok")).toBe(true);
  });

  describe("a statement that lands after the reading was judged", () => {
    /** July's statement, whose one line is the first of six cuotas: the plan the app learns from it. */
    const lateStatement: CardCanonicalStatement = {
      document: "vitest bank cupo 2026-07-24 clp.pdf",
      card_group: CARD_GROUP,
      close: "24/07/2026",
      period_from: "24/06/2026",
      period_to: "24/07/2026",
      pay_by: "05/08/2026",
      card_last4: LAST4,
      card_product: null,
      currency: "clp",
      layout: "compact",
      header: { ...EMPTY_CARD_STATEMENT_HEADER, next_period_from: "24/07/2026", next_period_to: "25/08/2026" },
      lines: [
        {
          kind: "installment_cuota",
          transaction_date: "2026-07-10",
          posting_date: null,
          printed_transaction_date: "10/07/2026",
          printed_posting_date: null,
          merchant: "VITEST CUOTAS",
          description: "VITEST CUOTAS",
          place: null,
          country: null,
          currency: "clp",
          amount: 120_000,
          origin_amount: null,
          installment: { number: 1, count: 6, cuota_amount: 20_000, total_amount: 120_000, interest_rate_text: null, cuota_type: null, plan_id: null },
          origin_card_last4: null,
          cuota_purchase: null,
          document: { line_id: "vitest-cupo-cuota-1", dedupe_key: "vitest-cupo-cuota-1", section: "compact", raw_text: "VITEST CUOTAS 01/06", duplicate_across_statements: false },
        } as CardCanonicalStatement["lines"][number],
      ],
    };
    // Cuotas 1 to 3 are billed by the September close.
    const PLAN_LEFT = 60_000;
    const statementLands = () => void importStatementDocumentsReplacing(accountId, [lateStatement]);
    const read = (bankClp: number) => {
      applyListing(feed(cupos(bankClp)), "card-movements-vitest-late.json");
      runIngestTask("cc_bank_cupo_check", { dry_run: false, recheck: false });
    };
    /** A purchase another source tells the app, with no new reading of the cupo. */
    const buys = (date: string) =>
      void insertLines(accountId, {
        lines: [{ transaction_date: date, merchant: "VITEST DESPUES", currency: "clp", amount: 7_000, raw_line: `${date} VITEST DESPUES` }],
        errors: [],
      });
    const outcome = () => ({
      verdicts: db
        .prepare(
          `SELECT s.currency, k.status, k.diff, k.app_owed, k.detail FROM cc_bank_cupo_checks k JOIN cc_bank_cupo_snapshots s ON s.id = k.snapshot_id
           WHERE s.account_id = ? ORDER BY s.currency`
        )
        .all(accountId),
      open: db
        .prepare(`SELECT condition_key, body FROM app_messages WHERE condition_key LIKE ? AND resolved_at IS NULL ORDER BY condition_key`)
        .all(`bank-cupo:${accountId}:%`),
    });
    const verdict = () => (outcome().verdicts as { currency: string; status: string; diff: number }[]).find((v) => v.currency === "clp")!;

    afterEach(() => {
      db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE ?`).run(`bank-cupo:${accountId}:%`);
      db.prepare(`DELETE FROM bank_difference_notices WHERE account_id = ?`).run(accountId);
    });

    it("ends the difference it explains", () => {
      read(BANK_CLP_USED + PLAN_LEFT);
      expect(verdict()).toMatchObject({ status: "mismatch", diff: -PLAN_LEFT });
      expect(outcome().open).toHaveLength(1);
      statementLands();
      expect(verdict()).toMatchObject({ status: "ok", diff: 0 });
      expect(outcome().open).toEqual([]);
    });

    it("opens the difference it makes", () => {
      read(BANK_CLP_USED);
      expect(outcome().open).toEqual([]);
      statementLands();
      expect(verdict()).toMatchObject({ status: "mismatch", diff: PLAN_LEFT });
      expect(outcome().open).toHaveLength(1);
    });

    it.each([
      ["the bank counts the plan", BANK_CLP_USED + PLAN_LEFT],
      ["the bank does not", BANK_CLP_USED],
    ])("ends as if the statement had come first: %s", (_name, bankClp) => {
      const inOrder = (steps: (() => void)[]) => {
        db.exec("SAVEPOINT vitest_cupo_order");
        try {
          for (const step of steps) step();
          return outcome();
        } finally {
          db.exec("ROLLBACK TO vitest_cupo_order; RELEASE vitest_cupo_order");
          clearAggregationCache();
        }
      };
      const readingFirst = inOrder([() => read(bankClp), statementLands]);
      expect(readingFirst).toEqual(inOrder([statementLands, () => read(bankClp)]));
    });

    it("keeps a verdict that stands, on the terms it follows from now", () => {
      statementLands();
      read(BANK_CLP_USED + PLAN_LEFT);
      const judged = outcome();
      db.prepare(`UPDATE cc_bank_cupo_checks SET detail = json_set(detail, '$.owed', NULL) WHERE snapshot_id IN (SELECT id FROM cc_bank_cupo_snapshots WHERE account_id = ?)`).run(accountId);
      resettleCardBankCupo(accountId);
      expect(outcome()).toEqual(judged);
    });

    it("holds the reading to no purchase made after it", () => {
      read(BANK_CLP_USED + PLAN_LEFT);
      vi.setSystemTime(new Date("2026-10-03T15:00:00Z"));
      buys("2026-10-03");
      statementLands();
      expect(verdict()).toMatchObject({ status: "ok", diff: 0 });
    });

    it("leaves the verdict when a purchase of the reading's day came later and the totals differ", () => {
      read(BANK_CLP_USED);
      buys("2026-10-02");
      statementLands();
      expect(verdict()).toMatchObject({ status: "ok", diff: 0 });
      expect(outcome().open).toEqual([]);
    });
  });

  it("does not compare across different closes", () => {
    const snapshot: BankCupoSnapshot = {
      id: 1,
      account_id: accountId,
      currency: "clp",
      observed_at: "2026-10-02T00:59:40.000Z",
      plastic_last4: LAST4,
      cupo_total: 5_000_000,
      cupo_utilizado: BANK_CLP_USED,
      cupo_disponible: 5_000_000 - BANK_CLP_USED,
      feed_close_iso: "2026-10-24",
    };
    expect(judgeBankCupo(snapshot, ccOwedByCurrency(accountId, "2026-10-02"))).toMatchObject({
      status: "indeterminate",
      reason: "the feed states the close 2026-10-24 but the app's latest is 2026-09-24",
    });
  });

  it("records a session with no summary as a failed capture, reported once", () => {
    const result = applyListing(
      feed({ status: "unavailable", reason: "the landing page made no cruceProductosOnline call this session" }),
      "card-movements-vitest-missing.json"
    );
    expect(result.bank_cupo).toEqual({
      status: "missing",
      error: "the landing page made no cruceProductosOnline call this session",
    });
    const first = judgeLatestBankCupoCapture({ issuer: "santander" });
    expect(first.capture_error).toMatch(/no cruceProductosOnline call/);
    expect(first.capture?.already_checked).toBe(false);
    expect(judgeLatestBankCupoCapture({ issuer: "santander" }).capture?.already_checked).toBe(true);
  });

  it("judges another bank's reading again only when the recheck names its bank", () => {
    const messageFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
    try {
      applyListing(feed(cupos()), "card-movements-vitest-stale.json");
      expect(judgeLatestBankCupoCapture({ issuer: "santander" }).verdicts.every((v) => v.status === "ok")).toBe(true);
      // After the reading, the ledger gains a purchase the bank had not listed when it was read.
      insertPlan("2026-09-30", 50_000, 2, "2026-10");
      const clpVerdict = () =>
        judgeLatestBankCupoCapture({ issuer: "santander" }).verdicts.find((v) => v.snapshot.currency === "clp")!;
      const differs = () =>
        (
          db
            .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE id > ? AND condition_key = ?`)
            .get(messageFloor, bankDifferenceConditionKey("cupo", accountId, "clp")) as { n: number }
        ).n;

      // A run that read another bank leaves this reading's verdict as it was judged.
      runIngestTask("cc_bank_cupo_check", { dry_run: false, recheck: false, recheck_issuer: "bci" });
      expect(clpVerdict()).toMatchObject({ status: "ok", fresh: false });
      expect(differs()).toBe(0);

      // A run that read this bank judges it again.
      runIngestTask("cc_bank_cupo_check", { dry_run: false, recheck: false, recheck_issuer: "santander" });
      expect(clpVerdict()).toMatchObject({ status: "mismatch", diff: 50_000 });
      expect(differs()).toBe(1);

      expect(() => runIngestTask("cc_bank_cupo_check", { dry_run: false, recheck: false, recheck_issuer: "nobank" })).toThrow(
        /unknown issuer/
      );
    } finally {
      db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(messageFloor);
    }
  });

  it("ignores a listing without balances, and re-applies idempotently", () => {
    const legacy = applyListing(feed(), "card-movements-vitest-legacy.json");
    expect(legacy.bank_cupo).toEqual({ status: "absent" });

    const ref = "card-movements-vitest-repeat.json";
    expect(applyListing(feed(cupos()), ref).bank_cupo.status).toBe("recorded");
    expect(applyListing(feed(cupos()), ref).bank_cupo.status).toBe("seen");
    expect(() => applyListing(feed(cupos(BANK_CLP_USED + 1)), ref)).toThrow(/already recorded differently/);
  });

  it("validates the balances before the import writes anything", () => {
    expect(() =>
      applyListing(
        feed({ status: "observed", observed_at: "2026-10-02T00:59:40.000Z", rows: [cupoRow("clp", 5_000_000, 1, { last4: OTHER_LAST4 })] }),
        "card-movements-vitest-bad.json"
      )
    ).toThrow(/routes to card master/);
    const lines = db
      .prepare(
        `SELECT COUNT(*) AS c FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`
      )
      .get(accountId) as { c: number };
    expect(lines.c).toBe(0);
  });
});
