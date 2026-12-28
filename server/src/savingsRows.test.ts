import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SAVINGS_ROW_KINDS, savingsRowKindFields, type SavingsRowsResponse } from "nw-tracker-contracts/dto/savingsRows";
import { accountTodayValue } from "./accountTodayValue.js";
import { totalDisplayDepositsClpForAccount } from "./accountDeposits.js";
import { buildAccountDetailBundle } from "./accountDetailBundle.js";
import { placeAccount } from "./accountPlacement.js";
import { buildAccountFlows } from "./flowsApi.js";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import "./expenseAssignmentWrites.js";
import { runLedgerIntegrityCheck } from "./ledgerIntegrity.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { createMovementForAccount } from "./movementCreate.js";
import { insertMovement } from "./movementWrites.js";
import { registerMovementsRoutes } from "./routes/movements.js";
import { SAVINGS_ROW_KINDS_KEY_PREFIX, savingsRowKindFindings, savingsRowsResponse, setSavingsRowKind } from "./savingsRows.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** A synthetic savings account in 1809; each case is undone. */
let account = 0;
beforeEach(() => {
  db.exec("SAVEPOINT vitest_savings_rows");
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_ahorro_vivienda'`).pluck().get();
  account = Number(db.prepare(`INSERT INTO accounts (name, asset_group_id) VALUES ('vitest savings rows', ?)`).run(group).lastInsertRowid);
  clearAggregationCache();
});
afterEach(() => {
  db.exec("ROLLBACK TO vitest_savings_rows; RELEASE vitest_savings_rows");
  clearAggregationCache();
});

const body = (amount: number, fields: object = {}) => ({ amount, currency: "clp", occurred_on: "1809-05-31", ...fields });
const stored = (id: number) =>
  db
    .prepare(
      `SELECT m.amount_minor AS amount, m.flow_kind, (SELECT part FROM movement_interest_parts p WHERE p.movement_id = m.id) AS part, f.kind AS flow
       FROM movements m JOIN flows f ON f.id = m.flow_id WHERE m.id = ?`
    )
    .get(id);
const kindless = (amount: number, note = "Intereses") => insertMovement({ accountId: account, amount, currency: "clp", occurredOn: "1809-05-31", note, evidence: APP_EVIDENCE });
const openKeys = () => openAppMessageKeys(SAVINGS_ROW_KINDS_KEY_PREFIX).filter((k) => k === `${SAVINGS_ROW_KINDS_KEY_PREFIX}${account}`);

describe("a movement entered by hand", () => {
  it("is refused with no kind, with half a credit's, or with a sign its kind does not have", () => {
    for (const fields of [{}, { flow_kind: "savings_earnings" }, { flow_kind: "deposit", interest_part: "interest" }, { flow_kind: "other" }]) {
      expect(() => createMovementForAccount(account, body(1_000, fields)), JSON.stringify(fields)).toThrow(/must state what it is/);
    }
    expect(() => createMovementForAccount(account, body(1_000, { flow_kind: "withdrawal" }))).toThrow(/must be negative/);
    expect(() => createMovementForAccount(account, body(-1_000, { flow_kind: "deposit" }))).toThrow(/must be positive/);
    expect(savingsRowsResponse(account)).toEqual({ unclassified: [], classified: [] });
  });

  it("is stored with the kind it states", () => {
    for (const kind of SAVINGS_ROW_KINDS) {
      const { flow_kind, interest_part, side } = savingsRowKindFields(kind);
      const amount = side === "in" ? 1_000 : -1_000;
      const made = createMovementForAccount(account, body(amount, { flow_kind, interest_part }));
      if (!made.ok) throw new Error(made.error);
      expect(stored(made.id), kind).toMatchObject({ amount, flow_kind, part: interest_part });
      expect(made.write.flow_kind).toBe(flow_kind);
    }
    expect(savingsRowsResponse(account).classified.map((r) => r.kind).sort()).toEqual([...SAVINGS_ROW_KINDS].sort());
  });
});

describe("the account's readers", () => {
  it("read every kind: the value is the signed sum, and a fee or the bank's credit is no deposit of the person's", async () => {
    const amounts = { deposit: 50_000, withdrawal: -7_000, interest: 300, inflation_adjustment: 20, cash_fee: -100, opening_balance: 10_000 };
    for (const kind of SAVINGS_ROW_KINDS) {
      const { flow_kind, interest_part } = savingsRowKindFields(kind);
      const made = createMovementForAccount(account, { ...body(amounts[kind], { flow_kind, interest_part }), occurred_on: "2025-05-31" });
      if (!made.ok) throw new Error(made.error);
    }
    clearAggregationCache();
    placeAccount(account);
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2025-05-31', 53220, 'clp')`).run(account);
    clearAggregationCache();
    expect(Object.values(amounts).reduce((a, b) => a + b, 0)).toBe(53_220);
    const flows = buildAccountFlows(account, {}, 1, 50);
    expect(flows?.rows.map((r) => r.amount).sort((a, b) => Number(a) - Number(b))).toEqual(Object.values(amounts).sort((a, b) => a - b));
    expect(accountTodayValue(account)).toMatchObject({ value_clp: 53_220 });
    expect(totalDisplayDepositsClpForAccount(account)).toBe(53_000);
    expect(await buildAccountDetailBundle(account, "clp", "monthly")).toBeTruthy();
  });
});

describe("a row on file", () => {
  it("takes each kind a person gives it, its flow's included, and the last one stands", () => {
    const id = kindless(1_000);
    expect(savingsRowsResponse(account).unclassified.map((r) => r.movement_id)).toEqual([id]);
    setSavingsRowKind(account, id, "interest");
    expect(stored(id)).toEqual({ amount: 1_000, flow_kind: "savings_earnings", part: "interest", flow: "interest" });
    setSavingsRowKind(account, id, "inflation_adjustment");
    expect(stored(id)).toMatchObject({ part: "inflation_adjustment" });
    setSavingsRowKind(account, id, "deposit");
    expect(stored(id)).toEqual({ amount: 1_000, flow_kind: "deposit", part: null, flow: "deposit" });
  });

  it("refuses a kind of the other sign, a row of another account, and interest on a deposit linked by hand", () => {
    const id = kindless(1_000);
    expect(() => setSavingsRowKind(account, id, "withdrawal")).toThrow(/must be negative/);
    expect(() => setSavingsRowKind(account, id + 1, "deposit")).toThrow(/not a row of account/);
    const checking = Number(db.prepare(`SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug = 'cash_eqs__cuenta_corriente' LIMIT 1`).pluck().get());
    expect(() => setSavingsRowKind(checking, id, "deposit")).toThrow(/not a savings account/);
    const paid = insertMovement({ accountId: checking, amount: -1_000, currency: "clp", occurredOn: "1809-05-30", note: "vitest", evidence: APP_EVIDENCE });
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
       VALUES (?, 'deposit', 0, 'funded_deposit', ?, ?, 1000, 1000, 'manual')`
    ).run(movementFlowId(paid), movementFlowId(id), checking);
    expect(() => setSavingsRowKind(account, id, "interest")).toThrow(/linked by hand/);
    expect(stored(id)).toMatchObject({ flow_kind: null });
  });

  it("is counted by one condition per account until each row has its kind", () => {
    const ids = [kindless(1_000), kindless(-500, "Depósito")];
    const check = () => runLedgerIntegrityCheck({ dryRun: false }, [{ section: "savings_kinds", prefixes: [SAVINGS_ROW_KINDS_KEY_PREFIX], run: () => ({ section: "savings_kinds", ...savingsRowKindFindings() }) }]);
    check();
    expect(openKeys()).toHaveLength(1);
    expect(savingsRowKindFindings().findings.find((f) => f.key === openKeys()[0])?.body).toMatch(/: 2 row/);
    setSavingsRowKind(account, ids[0]!, "deposit");
    expect(openKeys()).toHaveLength(1);
    setSavingsRowKind(account, ids[1]!, "withdrawal");
    expect(openKeys()).toEqual([]);
  });
});

describe("the routes", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerMovementsRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/accounts`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("list the rows and set a kind", async () => {
    const id = kindless(1_000);
    const put = (kind: string) =>
      fetch(`${base}/${account}/savings-rows/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind }) });
    expect((await put("salary")).status).toBe(400);
    expect((await put("deposit")).status).toBe(200);
    const listed = (await (await fetch(`${base}/${account}/savings-rows`)).json()) as SavingsRowsResponse;
    expect([listed.unclassified, listed.classified.map((r) => [r.movement_id, r.kind])]).toEqual([[], [[id, "deposit"]]]);
  });
});
