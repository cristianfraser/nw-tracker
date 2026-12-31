import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { addCalendarMonths, monthEndUtcYmd } from "nw-tracker-contracts/formats/months";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { totalDisplayDepositsClpForAccount } from "./accountDeposits.js";
import { valuationSeriesMonthlyPerformance } from "./accountPerformance.js";
import { placeAccount } from "./accountPlacement.js";
import { accountTodayValue } from "./accountTodayValue.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { loadDepositMatchCandidates } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { registerExpenseLinkSync } from "./expenseLinkSync.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { buildFlowsOverviewPayload } from "./flowsOverview.js";
import { convertMirrorPairs, MirrorConvertStaleError } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { insertMovement } from "./movementWrites.js";
import { registerFlowsRoutes } from "./routes/flows.js";
import { insertSavingsRow, savingsRowsResponse, setSavingsRowKind } from "./savingsRows.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** A synthetic savings account beside the test person's checking one; each case is undone. */
/** A closed month inside the test person's ledger, which starts nineteen months before today's. */
const MONTH = addCalendarMonths(chileCalendarTodayYmd().slice(0, 7), -12);
const DAY = monthEndUtcYmd(MONTH);
const AMOUNT = 731_357;
let account = 0;
let bank = 0;

beforeAll(() => {
  const id = cartolaCashAccountIdOptional("cuenta_corriente");
  if (id == null) throw new Error("the test database has no cuenta corriente");
  bank = id;
  // The routes sync the links after a write, as the app does (the setup file registers none).
  registerExpenseLinkSync(syncExpenseLinksNow);
});
beforeEach(() => {
  db.exec("SAVEPOINT vitest_outside_deposits");
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_ahorro_vivienda'`).pluck().get();
  account = Number(db.prepare(`INSERT INTO accounts (name, asset_group_id) VALUES ('vitest outside deposits', ?)`).run(group).lastInsertRowid);
  clearAggregationCache();
});
afterEach(() => {
  db.exec("ROLLBACK TO vitest_outside_deposits; RELEASE vitest_outside_deposits");
  clearAggregationCache();
});

const deposit = (amount = AMOUNT, note: string | null = "vitest deposit") =>
  insertSavingsRow({ accountId: account, amount, currency: "clp", occurredOn: DAY, note }, "deposit");
/** A debit of the checking account that prints a wire to another bank, as its cartola lists it. */
function wire(amount = AMOUNT): number {
  const note = `import:cartola|${MONTH}|401|Transf. Internet a otro Bancos|on:${MONTH}-28|amt:${-amount}|idx:97`;
  const id = insertMovement({ accountId: bank, amount: -amount, currency: "clp", occurredOn: `${MONTH}-28`, note, evidence: APP_EVIDENCE });
  stateListingFactsOfFixtures();
  return id;
}
const linksTo = (id: number) => db.prepare(`SELECT COUNT(*) FROM flow_links WHERE kind = 'funded_deposit' AND counterpart_flow_id = ?`).pluck().get(movementFlowId(id));
const overview = () => {
  clearAggregationCache();
  const p = buildFlowsOverviewPayload("clp", "split", null);
  const month = p.months.find((r) => r.period_month === MONTH);
  if (month == null) throw new Error(`no overview row for ${MONTH}`);
  return { month, total: p.totals };
};
const income = () => buildFlowsCheckingIncomePayload();
const statusOf = (id: number) => {
  const r = classifyDepositsReconciliation().rows.find((x) => x.movement_id === id);
  return r == null ? null : [r.status, r.outside_deposit];
};
const rowOf = (id: number) => savingsRowsResponse(account).classified.find((r) => r.movement_id === id);

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  registerFlowsRoutes(app);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: String(err) });
  });
  server = await new Promise<Server>((resolve) => {
    const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/income`;
});
afterAll(async () => {
  registerExpenseLinkSync(() => undefined);
  await new Promise((resolve) => server.close(resolve));
});
const send = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? null : JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const mark = (movement_ids: number[], income_kind?: string) => send("POST", "/outside-deposits", { movement_ids, income_kind });
const undo = (movement_ids: number[]) => send("POST", "/outside-deposits/undo", { movement_ids });

describe("a savings deposit someone else paid in", () => {
  it("is income of its day and no longer unexplained, and undoing it restores every figure", async () => {
    const empty = overview();
    const id = deposit();
    const before = overview();
    expect(before.month.cash_unexplained - empty.month.cash_unexplained).toBeCloseTo(AMOUNT, 0);
    expect(before.month.income).toBe(empty.month.income);

    expect(await mark([id], "parent_gift")).toEqual({ status: 200, json: { marked: 1 } });
    const after = overview();
    expect(after.month.income - before.month.income).toBeCloseTo(AMOUNT, 0);
    expect(after.total.income - before.total.income).toBeCloseTo(AMOUNT, 0);
    expect(after.month.cash_unexplained).toBeCloseTo(empty.month.cash_unexplained, 0);
    for (const k of ["deposits", "pl", "cash_change", "expenses"] as const) expect(after.month[k], k).toBe(before.month[k]);
    expect(income().lines.find((l) => l.movement_id === id)).toMatchObject({ account_id: account, received_on: DAY, amount_clp: AMOUNT });
    expect(income().income_kind_by_movement_id[id]).toBe("parent_gift");
    expect(statusOf(id)).toEqual(["resolved_outside_deposit", "marked"]);
    expect(rowOf(id)).toMatchObject({ kind: "deposit", outside_deposit: "marked", outside: { income_kind: "parent_gift", refund: false } });

    expect(await undo([id])).toEqual({ status: 200, json: { unmarked: 1 } });
    expect(overview()).toEqual(before);
    expect(income().lines.some((l) => l.movement_id === id)).toBe(false);
    expect(statusOf(id)?.[1]).toBe("can_mark");
    expect(rowOf(id)).toMatchObject({ outside_deposit: "can_mark", outside: null });
  }, 120_000);

  it("stays capital of the account: value, deposits and returns do not move", async () => {
    const id = deposit();
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`).run(account, DAY, AMOUNT);
    placeAccount(account);
    const read = () => {
      clearAggregationCache();
      return { value: accountTodayValue(account), deposits: totalDisplayDepositsClpForAccount(account), returns: valuationSeriesMonthlyPerformance(account, "clp") };
    };
    const before = read();
    expect(before.deposits).toBe(AMOUNT);
    expect(before.returns?.monthly.length).toBeGreaterThan(0);
    await mark([id]);
    expect(read()).toEqual(before);
  });

  it("takes each choice of a checking credit on the income page's routes", async () => {
    const id = deposit(AMOUNT, null);
    const path = `/movements/${id}`;
    // Not marked yet: a choice that says nothing of who paid is refused.
    expect((await send("PATCH", path, { note: "vitest" })).status).toBe(409);
    expect((await send("POST", `${path}/refund`, {})).status).toBe(409);
    expect((await send("PATCH", path, { income_kind: "parent_gift" })).status).toBe(200);
    // A row with no note reads as its account.
    const page = (await send("GET", "?unit=clp")).json as { lines: { movement_id: number; name: { text: string } }[] };
    expect(page.lines.find((l) => l.movement_id === id)?.name.text).toBe("vitest outside deposits");
    // Clearing the kind leaves unclassified income.
    expect((await send("PATCH", path, { income_kind: null })).status).toBe(200);
    expect(rowOf(id)?.outside).toEqual({ income_kind: null, refund: false });
    expect(income().lines.some((l) => l.movement_id === id)).toBe(true);

    // A refund of spending is no income: it lowers the month's expenses by as much.
    const asIncome = overview();
    expect((await send("POST", `${path}/refund`, {})).status).toBe(200);
    const asRefund = overview();
    expect(income().lines.some((l) => l.movement_id === id)).toBe(false);
    expect(income().refund_lines.some((l) => l.movement_id === id)).toBe(true);
    expect(asIncome.month.expenses - asRefund.month.expenses).toBeCloseTo(AMOUNT, 0);
    expect(asRefund.month.cash_unexplained).toBeCloseTo(asIncome.month.cash_unexplained, 0);
    expect(statusOf(id)?.[0]).toBe("resolved_outside_deposit");
    expect((await send("DELETE", `${path}/refund`)).status).toBe(200);
    expect(overview()).toEqual(asIncome);

    // Out of income is the same as not paid by someone else: nothing of the mark is left.
    await send("POST", `${path}/refund`, {});
    expect((await send("PATCH", path, { excluded: true })).status).toBe(200);
    expect(rowOf(id)).toMatchObject({ outside_deposit: "can_mark", outside: null });
    expect(income().excluded_lines.some((l) => l.movement_id === id)).toBe(false);
    expect(income().refund_lines.some((l) => l.movement_id === id)).toBe(false);
  }, 120_000);

  it("is marked with others, all or none", async () => {
    const ids = [deposit(), deposit(AMOUNT + 1)];
    const interest = insertSavingsRow({ accountId: account, amount: 90, currency: "clp", occurredOn: DAY, note: null }, "interest");
    expect((await mark([...ids, interest])).status).toBe(400);
    expect(ids.map((id) => rowOf(id)?.outside_deposit)).toEqual(["can_mark", "can_mark"]);
    expect((await mark([])).status).toBe(400);
    expect((await mark(ids, "rent")).status).toBe(400);
    expect((await mark(ids)).json).toEqual({ marked: 2 });
    expect((await undo([...ids, interest])).status).toBe(400);
    expect(ids.map((id) => rowOf(id)?.outside_deposit)).toEqual(["marked", "marked"]);
    expect((await undo(ids)).json).toEqual({ unmarked: 2 });
    expect((await undo(ids)).status).toBe(409);
  });

  it("is refused for a tax refund, which is income already", async () => {
    const id = deposit();
    db.prepare(
      `INSERT INTO f22_settlements (tax_year, kind, account_id, movement_id, occurred_on, amount_minor, description) VALUES (1999, 'refund', ?, ?, ?, ?, 'vitest')`
    ).run(account, id, DAY, AMOUNT);
    expect((await mark([id])).status).toBe(409);
    expect(income().lines.filter((l) => l.movement_id === id)).toHaveLength(1);
  });

  it("must stay a deposit while it is marked", async () => {
    const id = deposit();
    await mark([id]);
    expect(() => setSavingsRowKind(account, id, "interest")).toThrow(/someone else paid/);
    await undo([id]);
    setSavingsRowKind(account, id, "interest");
    expect(rowOf(id)?.outside_deposit).toBeNull();
  });
});

describe("a marked deposit and the debits of one's own", () => {
  it("a deposit only guessed to be a transfer from another own account can be marked, on both pages alike", async () => {
    const other = Number(
      db.prepare(`INSERT INTO accounts (name, asset_group_id) SELECT 'vitest other', asset_group_id FROM accounts WHERE id = ?`).run(account).lastInsertRowid
    );
    insertSavingsRow({ accountId: other, amount: -AMOUNT, currency: "clp", occurredOn: DAY, note: null }, "withdrawal");
    const id = deposit();
    expect(statusOf(id)).toEqual(["resolved_internal_transfer", "can_mark"]);
    expect(rowOf(id)?.outside_deposit).toBe("can_mark");
    expect((await mark([id])).status).toBe(200);
    expect(statusOf(id)).toEqual(["resolved_outside_deposit", "marked"]);
  });

  it("a deposit linked to a debit cannot be marked", async () => {
    const [out, id] = [wire(), deposit()];
    syncExpenseLinksNow();
    expect(linksTo(id)).toBe(1);
    expect(statusOf(id)).toEqual(["linked", null]);
    expect(await mark([id])).toMatchObject({ status: 409 });
    expect((await send("PATCH", `/movements/${id}`, { income_kind: "parent_gift" })).status).toBe(409);
    expect(rowOf(id)).toMatchObject({ outside_deposit: null, outside: null });
    expect(out).toBeGreaterThan(0);
  });

  it("a debit that arrives later is not linked to it, and a pair with it is refused", async () => {
    const id = deposit();
    await mark([id]);
    const out = wire();
    syncExpenseLinksNow();
    expect(linksTo(id)).toBe(0);
    expect(loadDepositMatchCandidates().some((c) => c.movement_id === id)).toBe(false);
    expect(listMirrorPairCandidates().some((c) => c.in.movement_id === id || c.in_alternatives.some((a) => a.leg.movement_id === id))).toBe(false);
    expect(() => convertMirrorPairs([{ out_movement_id: out, in_movement_id: id }])).toThrow(MirrorConvertStaleError);
    expect(rowOf(id)?.outside_deposit).toBe("marked");
    // Undone, the debit finds it.
    await undo([id]);
    expect(linksTo(id)).toBe(1);
  });
});
