/** Rules on made-up figures; then the estimate and the check on the synthetic person's own database, in a transaction undone after each. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAggregationCache } from "../cacheRegistry.js";
import { hasOpenAppMessage, resolveAppMessagesByHand } from "../appMessages.js";
import { db } from "../db.js";
import { checkBankInterest, runLedgerIntegrityCheck } from "../ledgerIntegrity.js";
import { insertSavingsRow } from "../savingsRows.js";
import { createMovementForAccount } from "../movementCreate.js";
import { ipcReajuste, type OfficialIpcLookup } from "../siiOfficialIpc.js";
import { bankInterestNotEstimated, depositRealInterest, estimatedBankInterest, updatedToDecember } from "./bankInterest.js";
import { bankInterestConditionKey, depositCertificateYears, judgeBankInterest, settleBankInterest } from "./bankInterestCheck.js";
import { buildF22Draft } from "./draft.js";

describe("the rules", () => {
  const period = { start_on: "a", end_on: "b", principal: 1_000_000, payout: 1_005_000 };
  const uf = (end: number) => (d: string) => (d === "a" ? 1_000 : end);

  it("takes the principal's inflation off the interest, and no deflation", () => {
    expect(depositRealInterest(period, uf(1_002))).toBe(3_000);
    expect(depositRealInterest(period, uf(1_010))).toBe(-5_000);
    expect(depositRealInterest(period, uf(990))).toBe(5_000);
  });

  // October to November of 2096 is 0,7 %.
  const lookup: OfficialIpcLookup = (m) => (m < "2096-11-01" ? { variationPct: 0, indexPoints: 100, splicedRatio: null } : { variationPct: 0.7, indexPoints: 100.7, splicedRatio: null });

  it("rounds a bank's month as a whole, each sign apart, and each bank by itself", () => {
    const ipc = ipcReajuste({ round: true, floorAtZero: true, lookup, latestMonth: "2096-11-01" });
    const paid = (informant: string, real: number, paid_on = "2096-11-05") => ({ informant, real, paid_on });
    expect(updatedToDecember([paid("a", 333), paid("a", 333)], 2096, ipc)).toEqual({ positive: 671, negative: 0 });
    expect(updatedToDecember([paid("a", 333), paid("b", 333)], 2096, ipc)).toEqual({ positive: 670, negative: 0 });
    expect(updatedToDecember([paid("a", 1_000), paid("a", -1_000), paid("a", 500, "2096-12-03")], 2096, ipc)).toEqual({ positive: 1_507, negative: 1_007 });
    expect(() => updatedToDecember([paid("a", 1, "2095-11-05")], 2096, ipc)).toThrow(/2095/);
  });
});

describe("a year of a savings account", () => {
  const TAX_YEAR = 2026;
  const TODAY = "2026-06-01";
  let account = 0;
  const statedBySii = (positive: number, negative = 0, informants = 1) => {
    const ins = db.prepare(`INSERT INTO sii_informed_dj (tax_year, dj_code, field, value, source_file) VALUES (?, 1890, ?, ?, 'vitest')`);
    ins.run(TAX_YEAR, "A: Cantidad de Informantes", String(informants));
    ins.run(TAX_YEAR, "B: Intereses / Positivo", String(positive));
    ins.run(TAX_YEAR, "C: Intereses / Negativo", String(negative));
  };
  const credit = (amount: number, part: "interest" | "inflation_adjustment") =>
    insertSavingsRow({ accountId: account, amount, currency: "clp", occurredOn: "2025-12-31", note: "vitest" }, part);

  beforeEach(() => {
    db.exec("SAVEPOINT vitest_bank_interest");
    db.prepare(`DELETE FROM sii_informed_dj WHERE tax_year = ? AND dj_code = 1890`).run(TAX_YEAR);
    db.prepare(`DELETE FROM sii_f22_filed WHERE tax_year = ?`).run(TAX_YEAR);
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_ahorro_vivienda'`).get() as { id: number };
    account = Number(db.prepare(`INSERT INTO accounts (name, asset_group_id) VALUES ('vitest ahorro', ?)`).run(group.id).lastInsertRowid);
    clearAggregationCache();
  });
  afterEach(() => {
    db.exec("ROLLBACK TO vitest_bank_interest; RELEASE vitest_bank_interest");
    clearAggregationCache();
  });

  it("is estimated as code 152 from the interest alone, until the DJ is on file", () => {
    credit(5_000, "interest");
    credit(90_000, "inflation_adjustment");
    const draft = buildF22Draft(TAX_YEAR, TODAY);
    expect(draft.draft).toMatchObject({ 152: 5_000, 1878: 5_000 });
    expect(draft.estimatedCodes).toEqual(expect.arrayContaining([152, 1878]));

    statedBySii(7_000);
    clearAggregationCache();
    const stated = buildF22Draft(TAX_YEAR, TODAY);
    expect(stated.draft[152]).toBe(7_000);
    expect(stated.estimatedCodes).not.toContain(152);
  });

  it("is a line-17 loss (169), deducted from the year's gains, when inflation was higher", () => {
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__dap'`).get() as { id: number };
    const other = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_vista'`).get() as { id: number };
    db.prepare(`UPDATE accounts SET asset_group_id = ? WHERE asset_group_id = ?`).run(other.id, group.id);
    const loss = () => buildF22Draft(TAX_YEAR, TODAY).lossOffset.parts.reduce((s, p) => s + p.lossClp, 0);
    const before = { loss: loss(), draft: buildF22Draft(TAX_YEAR, TODAY).draft };
    const dap = Number(db.prepare(`INSERT INTO accounts (name, asset_group_id) VALUES ('vitest dap', ?)`).run(group.id).lastInsertRowid);
    const put = db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, 'vitest')`);
    put.run(dap, 100_000_000, "2025-03-03");
    put.run(dap, -100_000_000, "2025-05-05");
    clearAggregationCache();
    const { negative, net } = estimatedBankInterest(2025, TODAY, { fromYmd: "2025-01-01", throughYmd: "2025-12-31" });
    expect(net).toBe(-negative);
    expect(negative).toBeGreaterThan(0);
    const draft = buildF22Draft(TAX_YEAR, TODAY);
    expect(draft.estimatedCodes).toContain(169);
    expect(draft.draft[152]).toBeUndefined();
    expect(loss() - before.loss).toBe(negative);
    expect(draft.draft[304] ?? 0).toBeLessThanOrEqual(before.draft[304] ?? 0);
  });

  it("names a credit nobody marked, only while the figure is an estimate", () => {
    db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, flow_kind, note) VALUES (?, 100, 'clp', '2025-12-31', 'savings_earnings', 'vitest')`).run(account);
    const window = { fromYmd: "2025-01-01", throughYmd: "2025-12-31" };
    expect(bankInterestNotEstimated(TAX_YEAR, 2025, window, TODAY)).toEqual([{ reason: "unmarked", deposit_number: null, from: "2025-12-31", to: "2025-12-31" }]);
    statedBySii(0);
    expect(bankInterestNotEstimated(TAX_YEAR, 2025, window, TODAY)).toEqual([]);
  });

  it("raises a difference with the SII once, says which side has what, and ends when they agree", () => {
    const key = bankInterestConditionKey(TAX_YEAR);
    credit(5_000, "interest");
    statedBySii(5_070, 0, 2);
    const v = settleBankInterest(TAX_YEAR, TODAY);
    expect(v).toMatchObject({ status: "differs", informants: 2, payers: 1, computed: { positive: 5_000, negative: 0 } });
    expect(v?.body).toMatch(/SII states \+5070 .* give \+5000/);
    expect(v?.body).toMatch(/counts 2 informant\(s\), the app has interest from 1/);
    expect(hasOpenAppMessage(key)).toBe(true);
    db.prepare(`UPDATE sii_informed_dj SET value = '5000' WHERE tax_year = ? AND field LIKE 'B:%'`).run(TAX_YEAR);
    expect(settleBankInterest(TAX_YEAR, TODAY)?.status).toBe("agrees");
    expect(hasOpenAppMessage(key)).toBe(false);
  });

  it("closed by hand, stays closed until a compared figure changes, on either side", () => {
    const key = bankInterestConditionKey(TAX_YEAR);
    const nightly = (today = TODAY) => {
      clearAggregationCache();
      return runLedgerIntegrityCheck({ dryRun: false }, [{ section: "bank_interest", prefixes: ["bank-interest:"], run: () => checkBankInterest(today) }]);
    };
    const sii = (value: number) => db.prepare(`UPDATE sii_informed_dj SET value = ? WHERE tax_year = ? AND field LIKE 'B:%'`).run(String(value), TAX_YEAR);
    credit(5_000, "interest");
    statedBySii(5_070);
    expect(nightly().raised).toContain(key);
    resolveAppMessagesByHand(key);
    expect(nightly().raised).not.toContain(key);
    expect(nightly("2026-07-15").raised).not.toContain(key);
    settleBankInterest(TAX_YEAR, TODAY);
    expect(hasOpenAppMessage(key)).toBe(false);

    sii(5_080);
    expect(nightly().raised).toContain(key);
    resolveAppMessagesByHand(key);
    credit(10, "interest");
    expect(nightly().raised).toContain(key);
    resolveAppMessagesByHand(key);

    // Agreeing ends it, so the figures of before are news again.
    sii(5_010);
    expect(nightly().resolved).not.toContain(key);
    sii(5_080);
    expect(nightly().raised).toContain(key);
  });

  describe("whether a bank has a deposit certificate to give", () => {
    const paid = (today = TODAY) => {
      clearAggregationCache();
      return depositCertificateYears({ bank: "vitestbank", years: [2025] }, today).years[0]?.paid;
    };
    const certified = (bank: string, start: string, end: string) => {
      const dap = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__dap'`).get() as { id: number };
      if (!db.prepare(`SELECT 1 FROM accounts WHERE asset_group_id = ?`).get(dap.id)) db.prepare(`INSERT INTO accounts (name, asset_group_id) VALUES ('vitest dap', ?)`).run(dap.id);
      db
        .prepare(
          `INSERT INTO term_deposit_periods (bank, deposit_number, start_on, end_on, currency, principal_minor, payout_minor) VALUES (?, '099900000019', ?, ?, 'clp', 1000000, 1000900)`
        )
        .run(bank, start, end);
    };

    it("it has none where the SII counts only payers and pesos the app has without a deposit", () => {
      credit(5_000, "interest");
      statedBySii(5_000);
      expect(paid()).toBe("no");
    });

    it("is unknown without the SII's word, and where the SII states more pesos or more payers than the app has", () => {
      credit(5_000, "interest");
      expect(paid()).toBe("unknown");
      statedBySii(5_000, 0, 2);
      expect(paid()).toBe("unknown");
      db.prepare(`UPDATE sii_informed_dj SET value = '5001' WHERE tax_year = ? AND field LIKE 'B:%'`).run(TAX_YEAR);
      db.prepare(`UPDATE sii_informed_dj SET value = '1' WHERE tax_year = ? AND field LIKE 'A:%'`).run(TAX_YEAR);
      expect(paid()).toBe("unknown");
    });

    it("has one for a year in which a deposit of it was paid, whatever the SII says", () => {
      credit(5_000, "interest");
      statedBySii(5_000);
      certified("vitestbank", "2025-11-03", "2025-12-03");
      expect(paid()).toBe("yes");
    });

    it("is unknown while a deposit runs through the year and nothing states its renewals", () => {
      credit(5_000, "interest");
      statedBySii(5_000);
      certified("vitestbank", "2024-11-04", "2024-12-04");
      expect(paid()).toBe("unknown");
    });
  });

  it("holds a certificate to the ledger and to the formula", () => {
    db.prepare(
      `INSERT INTO term_deposit_certificates (bank, year, certificate_number, currency, real_positive_minor, real_negative_minor, adjusted_positive_minor, adjusted_negative_minor, other_rows)
       VALUES ('vitestbank', 2025, '7000009', 'clp', 999999, 0, 999999, 0, 0)`
    ).run();
    db.prepare(
      `INSERT INTO term_deposit_periods (bank, deposit_number, start_on, end_on, currency, principal_minor, payout_minor, real_interest_minor, origin)
       VALUES ('vitestbank', '099900000009', '2025-11-03', '2025-12-03', 'clp', 1000000, 1000001, 999999, '03')`
    ).run();
    statedBySii(999_999);
    const v = judgeBankInterest(TAX_YEAR, TODAY);
    expect(v?.stated).toEqual({ positive: 999_999, negative: 0 });
    expect(v?.differences).toEqual(expect.arrayContaining([expect.stringMatching(/states 999999 of real interest .* formula gives/)]));
  });

  it("marks a hand-entered credit, and refuses the mark elsewhere", () => {
    const body = { amount: 1_200, currency: "clp", occurred_on: "2025-12-31", flow_kind: "savings_earnings", interest_part: "interest" };
    const r = createMovementForAccount(account, body);
    if (!r.ok) throw new Error(r.error);
    expect(r.write.flow_kind).toBe("savings_earnings");
    expect(db.prepare(`SELECT part FROM movement_interest_parts WHERE movement_id = ?`).get(r.id)).toEqual({ part: "interest" });
    expect(() => createMovementForAccount(account, { ...body, amount: -1 })).toThrow(/positive/);
    expect(() => createMovementForAccount(account, { ...body, interest_part: "other" })).toThrow(/must state what it is/);
    const checking = db.prepare(`SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug = 'cash_eqs__cuenta_corriente' LIMIT 1`).get() as { id: number };
    expect(() => createMovementForAccount(checking.id, body)).toThrow(/housing savings/);
  });
});
