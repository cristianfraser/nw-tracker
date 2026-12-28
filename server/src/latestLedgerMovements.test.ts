import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { deleteTempCardMaster } from "./test/tempCardMaster.js";
import type { FlowsOverviewIncome } from "./flowsOverview.js";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import type { LatestRowSources } from "./latestMovementOrder.js";
import { latestRowSources } from "./latestMovementTimes.js";
import { ledgerMovementDirection, latestMovementRowsKeyed, listedLedgerMovements } from "./latestMovements.js";
import type { FlowsApiRow } from "./flowsApi.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const noIncome: FlowsOverviewIncome = {
  lines: [],
  manual: [],
  work_earnings: [],
  income_kind_by_movement_id: {},
  payroll_period_by_movement_id: {},
};
const today = "1803-07-31";
const noForeign = new Set<number>();

function createAccount(name: string): number {
  const group = db
    .prepare(
      `SELECT a.asset_group_id AS id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE g.slug LIKE '%cuenta_corriente%' ORDER BY a.id LIMIT 1`
    )
    .get() as { id: number };
  const key = `import:panel|vitest-latest-ledger-${name}`;
  return Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group.id, `Vitest LL · ${name}`, key, key)
      .lastInsertRowid
  );
}

describe("ledger movements in «Últimos movimientos»", () => {
  let cash = 0;
  let fund = 0;
  const ids = { anchor: 0, deposit: 0, transfer: 0, sale: 0, dividend: 0, late: 0 };

  beforeAll(() => {
    cash = createAccount("cash");
    fund = createAccount("fund");
    ids.anchor = insertMovement({ accountId: cash, amount: 500_000, currency: "clp", occurredOn: "1803-07-01", note: "saldo final", evidence: { kind: "cartola_anchor", documentKey: "vitest-ll" } });
    ids.deposit = insertMovement({ accountId: fund, amount: 80_000, currency: "clp", occurredOn: "1803-07-05", note: "Vitest LL pension credit", flowKind: "deposit", evidence: APP_EVIDENCE });
    ids.transfer = insertMovement({ fromAccountId: cash, toAccountId: fund, amount: 30_000, currency: "clp", occurredOn: "1803-07-10", note: "Vitest LL own transfer", evidence: APP_EVIDENCE });
    ids.sale = insertMovement({ fromAccountId: fund, toAccountId: cash, amount: 20_000, currency: "clp", occurredOn: "1803-07-12", note: "Vitest LL sale", flowKind: "stock_sell", unitsDelta: -2, evidence: APP_EVIDENCE });
    ids.dividend = insertMovement({ fromAccountId: fund, toAccountId: cash, amount: 1_500, currency: "clp", occurredOn: "1803-07-14", note: "Vitest LL dividend", flowKind: "dividend_payout", evidence: APP_EVIDENCE });
    ids.late = insertMovement({ accountId: cash, amount: -4_000, currency: "clp", occurredOn: "1803-07-02", note: "Vitest LL fee written last", evidence: APP_EVIDENCE });
  });

  afterAll(() => {
    db.prepare(`DELETE FROM movements WHERE from_account_id IN (?, ?) OR to_account_id IN (?, ?)`).run(cash, fund, cash, fund);
    deleteTempCardMaster(cash);
    deleteTempCardMaster(fund);
  });

  const mine = (): FlowsApiRow[] => listedLedgerMovements().filter((r) => Object.values(ids).includes(r.id));

  it("lists every movement once, a transfer from its origin, and leaves the opening anchor out", () => {
    const rows = mine();
    expect(rows.map((r) => r.id).sort((a, b) => a - b)).toEqual(
      [ids.deposit, ids.transfer, ids.sale, ids.dividend, ids.late].sort((a, b) => a - b)
    );
    const transfer = rows.find((r) => r.id === ids.transfer)!;
    expect([transfer.internal, transfer.account_id, transfer.counterpart_account_id]).toEqual([true, cash, fund]);
  });

  it("ranks by write stamp, shows each row's own day and says which way the money went", () => {
    const keyed = latestMovementRowsKeyed([], noIncome, new Set(), 100, today, noForeign, [], "clp", undefined, latestRowSources(), mine());
    const rows = keyed.map((k) => k.row);
    // Written last, dated earliest: on top, under its own day.
    expect(rows.map((r) => (r.kind === "movement" ? [r.movement.movement_id, r.on] : null))).toEqual([
      [ids.late, "1803-07-02"],
      [ids.dividend, "1803-07-14"],
      [ids.sale, "1803-07-12"],
      [ids.transfer, "1803-07-10"],
      [ids.deposit, "1803-07-05"],
    ]);
    const byId = new Map(rows.map((r) => [r.kind === "movement" ? r.movement.movement_id : 0, r]));
    const shape = (id: number) => {
      const r = byId.get(id)!;
      if (r.kind !== "movement") throw new Error("not a movement row");
      return [r.direction, r.neutral_tone, r.movement.from?.id ?? null, r.movement.to.id, r.movement.amount.value, r.movement.units_delta];
    };
    expect(shape(ids.deposit)).toEqual(["in", null, null, fund, 80_000, null]);
    expect(shape(ids.transfer)).toEqual(["neutral", null, cash, fund, 30_000, null]);
    expect(shape(ids.sale)).toEqual(["neutral", "in", fund, cash, 20_000, 2]);
    expect(shape(ids.dividend)).toEqual(["in", null, fund, cash, 1_500, null]);
    expect(shape(ids.late)).toEqual(["out", null, null, cash, 4_000, null]);
    expect(rows.every((r) => r.kind !== "movement" || r.movement.converted === null)).toBe(true);
    // The details panel's figures: a sale's price per share; no rate on a one-currency movement.
    const sale = byId.get(ids.sale)!;
    if (sale.kind !== "movement") throw new Error("not a movement row");
    expect([sale.movement.unit_price, sale.movement.rate, sale.movement.counter_units_delta]).toEqual([
      { value: 10_000, currency: "clp" },
      null,
      null,
    ]);
  });

  it("never lists a movement whose flow another row already shows", () => {
    const transferFlow = (db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(ids.transfer) as { flow_id: number }).flow_id;
    // A line of the transfer's flow owns it, even one the list does not draw (a cuota line here).
    const line = { flow_id: transferFlow, source: "checking", line_role: "installment_cuota" } as FlowCcExpenseLineRow;
    const real = latestRowSources();
    const sources: LatestRowSources = {
      flows: (refs) => real.flows(refs),
      stamps: (refs) => real.stamps(refs.map((r) => (r.kind === "line" ? { kind: "none" } : r))),
    };
    const keyed = latestMovementRowsKeyed([line], noIncome, new Set(), 100, today, noForeign, [], "clp", undefined, sources, mine());
    expect(keyed.some((k) => k.row.kind === "movement" && k.row.movement.movement_id === ids.transfer)).toBe(false);
  });

  it("needs the rows' flows to tell a movement apart", () => {
    expect(() => latestMovementRowsKeyed([], noIncome, new Set(), 10, today, noForeign, [], "clp", undefined, undefined, mine())).toThrow(
      /need the rows' flows/
    );
  });
});

describe("ledgerMovementDirection", () => {
  const row = (over: Partial<FlowsApiRow>) => ({ id: 1, internal: false, flow_kind: null, money_direction: null, ...over }) as FlowsApiRow;
  it("a sale is neutral drawn green, a buy or an fx exchange plain neutral, a split neutral", () => {
    expect(ledgerMovementDirection(row({ internal: true, flow_kind: "stock_sell", money_direction: "out" }))).toEqual({ direction: "neutral", neutral_tone: "in" });
    expect(ledgerMovementDirection(row({ internal: true, flow_kind: "stock_buy", money_direction: "out" }))).toEqual({ direction: "neutral", neutral_tone: null });
    expect(ledgerMovementDirection(row({ internal: true, flow_kind: "fx_exchange", money_direction: "out" }))).toEqual({ direction: "neutral", neutral_tone: null });
    expect(ledgerMovementDirection(row({ flow_kind: "stock_split", money_direction: "in" }))).toEqual({ direction: "neutral", neutral_tone: null });
  });
});
