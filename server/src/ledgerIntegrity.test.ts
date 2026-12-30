import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { ensureFintualNamedGoalAccount } from "./fintualNamedGoals.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { cardCuotaFindings, checkLinks, checkNegativeUnits, runLedgerIntegrityCheck } from "./ledgerIntegrity.js";
import { checkFailedConditionKey } from "./checkFailures.js";
import { insertAppMessage } from "./appMessages.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const PREFIX = "vitest ledger integrity";
const TICKER = "VTLEDGERINT";

let cashA = 0;
let cashB = 0;
let stock = 0;

function account(slug: string, name: string, ticker: string | null = null): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number };
  return Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`)
      .run(group.id, `${PREFIX} ${name}`, `vitest:ledger-integrity|${name}`, ticker).lastInsertRowid
  );
}

const key = () => `negative-units:${stock}`;

function trade(kind: "stock_buy" | "stock_sell", units: string, day: string, cash = cashA): void {
  const [from, to] = kind === "stock_buy" ? [cash, stock] : [stock, cash];
  insertMovement({ fromAccountId: from, toAccountId: to, amount: 50, currency: "usd", occurredOn: day, unitsDelta: units, flowKind: kind, evidence: APP_EVIDENCE });
}

const mine = () => checkNegativeUnits().findings.filter((f) => f.key === key());

function openCount(): number {
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key()) as { n: number }
  ).n;
}

function openBodies(): string[] {
  const rows = db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).all(key()) as { body: string }[];
  return rows.map((r) => r.body);
}

beforeAll(() => {
  cashA = account("cash_eqs__cash_savings__broker_usd__usd", "USD A");
  cashB = account("cash_eqs__cuenta_usd__usd", "USD B");
  stock = account("brokerage_acciones__spy", "stock", TICKER);
});

afterEach(() => {
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key());
  db.prepare(`DELETE FROM movements WHERE from_account_id IN (?, ?, ?) OR to_account_id IN (?, ?, ?) OR account_id IN (?, ?, ?)`).run(
    cashA, cashB, stock, cashA, cashB, stock, cashA, cashB, stock
  );
});

afterAll(() => {
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?, ?)`).run(cashA, cashB, stock);
});

describe("ledger integrity: units never below zero", () => {
  it("finds a sale with no shares bought before it", () => {
    trade("stock_sell", "1", "2097-03-04");
    expect(mine()).toHaveLength(1);
  });

  it("passes a position bought before it is sold, and a buy and sale of one day in either order", () => {
    trade("stock_sell", "1", "2097-03-02");
    trade("stock_buy", "1", "2097-03-02");
    trade("stock_buy", "2", "2097-03-05");
    trade("stock_sell", "2", "2097-03-09");
    expect(mine()).toEqual([]);
  });

  it("names the first day a sale leaves the position below zero", () => {
    trade("stock_buy", "2", "2097-03-02");
    trade("stock_sell", "3", "2097-03-04");
    trade("stock_buy", "5", "2097-03-06");
    const [f] = mine();
    expect(f?.body).toContain("2097-03-04");
    expect(f?.body).toContain("-1 units");
  });

  it("states the units as they are stored, without the float noise of their sum", () => {
    trade("stock_buy", "0.1", "2097-03-02");
    trade("stock_buy", "0.2", "2097-03-03");
    trade("stock_sell", "0.4", "2097-03-04");
    expect(0.1 + 0.2 - 0.4).not.toBe(-0.1);
    expect(mine()[0]?.body).toContain("holds -0.1 units at");
  });

  it("holds each broker's shares on their own: selling at one what was bought at the other is a finding", () => {
    trade("stock_buy", "3", "2097-03-02", cashA);
    trade("stock_sell", "1", "2097-03-03", cashB);
    const [f] = mine();
    expect(f?.body).toContain(`held against ${PREFIX} USD B`);
  });

  it("raises the condition once, keeps it open while found, and resolves it once the ledger is fixed", () => {
    trade("stock_sell", "1", "2097-03-04");
    expect(runLedgerIntegrityCheck({ dryRun: true }).raised).toContain(key());
    expect(openCount()).toBe(0);
    const first = runLedgerIntegrityCheck({ dryRun: false });
    expect(first.raised).toContain(key());
    expect(openCount()).toBe(1);
    expect(runLedgerIntegrityCheck({ dryRun: false }).raised).not.toContain(key());
    expect(openCount()).toBe(1);
    // An earlier sale moves the finding: the same notification states it.
    trade("stock_sell", "1", "2097-03-03");
    expect(runLedgerIntegrityCheck({ dryRun: false }).raised).not.toContain(key());
    expect(openBodies()).toEqual([expect.stringContaining("at the end of 2097-03-03")]);
    trade("stock_buy", "2", "2097-03-01");
    expect(runLedgerIntegrityCheck({ dryRun: false }).resolved).toContain(key());
    expect(openCount()).toBe(0);
  });
});

describe("ledger integrity: a goal known only by its mails' name", () => {
  it("is a finding when its mails sell more cuotas than they buy", () => {
    rolledBack(() => {
      const goal = ensureFintualNamedGoalAccount(`${PREFIX} goal`);
      const found = () => checkNegativeUnits().findings.filter((f) => f.key === `negative-units:${goal}`);
      insertMovement({ accountId: goal, amount: 1000, currency: "clp", occurredOn: "2097-03-02", unitsDelta: "2", evidence: APP_EVIDENCE });
      expect(found()).toEqual([]);
      insertMovement({ accountId: goal, amount: -2000, currency: "clp", occurredOn: "2097-03-04", unitsDelta: "-3", evidence: APP_EVIDENCE });
      expect(found()).toMatchObject([{ body: expect.stringContaining("until its certificado is imported") }]);
    });
  });
});

describe("ledger integrity: links resolve", () => {
  it("names live flow evidence whose row is gone", () => {
    trade("stock_buy", "1", "2097-03-02");
    const mv = db.prepare(`SELECT id FROM movements WHERE to_account_id = ?`).get(stock) as { id: number };
    const ghost = (db.prepare(`SELECT MAX(id) + 1000 AS id FROM movements`).get() as { id: number }).id;
    expect(checkLinks().findings.map((f) => f.key)).not.toContain("flow-evidence");
    db.prepare(`UPDATE flow_evidence SET source_row_id = ? WHERE source_table = 'movements' AND source_row_id = ?`).run(ghost, mv.id);
    try {
      const f = checkLinks().findings.find((x) => x.key === "flow-evidence");
      expect(f?.body).toContain(`movements: 1 (first id ${ghost})`);
    } finally {
      db.prepare(`UPDATE flow_evidence SET source_row_id = ? WHERE source_table = 'movements' AND source_row_id = ?`).run(mv.id, ghost);
    }
  });
});

describe("ledger integrity: a section that cannot run", () => {
  it("is listed as failed while the other sections still raise", () => {
    trade("stock_sell", "1", "2097-03-02");
    const flow = (db.prepare(`SELECT flow_id FROM movements WHERE from_account_id = ?`).get(stock) as { flow_id: number }).flow_id;
    const planted = Number(
      db
        .prepare(
          `INSERT INTO flow_evidence (flow_id, source_kind, source_table, source_row_id, authority) VALUES (?, 'manual', 'vitest_unknown_table', 1, 1)`
        )
        .run(flow).lastInsertRowid
    );
    try {
      const r = runLedgerIntegrityCheck({ dryRun: true });
      expect(r.failed).toEqual([expect.stringMatching(/^links: .*vitest_unknown_table/)]);
      expect(r.sections.map((s) => s.section)).toEqual(["units", "anchor", "card_cuotas", "card_parts", "contributions", "unexplained", "dj1929", "bank_interest", "savings_kinds", "broker_lines", "own_transfers"]);
      expect(r.raised).toContain(`negative-units:${stock}`);
    } finally {
      db.prepare(`DELETE FROM flow_evidence WHERE id = ?`).run(planted);
    }
  });
});

describe("ledger integrity: check-failed:ledger-integrity:<section>", () => {
  const key = checkFailedConditionKey("ledger-integrity", "anchor");
  const open = () =>
    (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as { n: number }).n;
  afterAll(() => {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
  });

  it("a section that throws raises it once (never on a dry run); its next run that completes ends it", () => {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
    let broken = true;
    const sections = [
      {
        section: "anchor" as const,
        prefixes: ["vitest-ledger-integrity-none:"],
        run: () => {
          if (broken) throw new Error("vitest section broke");
          return { section: "anchor" as const, checked: 0, findings: [] };
        },
      },
    ];
    expect(runLedgerIntegrityCheck({ dryRun: true }, sections).failed).toHaveLength(1);
    expect(open()).toBe(0);
    runLedgerIntegrityCheck({ dryRun: false }, sections);
    const r = runLedgerIntegrityCheck({ dryRun: false }, sections);
    expect(r.failed).toEqual(["anchor: vitest section broke"]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ?`).get(key)).toEqual({ n: 1 });
    broken = false;
    runLedgerIntegrityCheck({ dryRun: true }, sections);
    expect(open()).toBe(1);
    expect(runLedgerIntegrityCheck({ dryRun: false }, sections).failed).toEqual([]);
    expect(open()).toBe(0);
  });
});

describe("ledger integrity: card cuotas", () => {
  it("names each facturación stream whose cuotas the plans do not explain, by card, month and stream", () => {
    const f = cardCuotaFindings(7, "Card A", [
      { billing_month: "2097-01", billed: 100, cuota_a_pagar: 100, cancelled: 0, unexplained: 0 },
      { billing_month: "2097-02", billed: 150, cuota_a_pagar: 100, cancelled: 20, unexplained: 30 },
      { billing_month: "2097-02", currency: "usd", billed: 10.5, cuota_a_pagar: 12, cancelled: 0, unexplained: -1.5 },
    ]);
    expect(f.map((x) => x.key)).toEqual(["card-history:7:2097-02", "card-history:7:2097-02:usd"]);
    expect(f.map((x) => x.body)).toEqual([
      "Card A, facturación 2097-02: the statement bills 150 in cuotas, the plans 100 (nota-cancelled 20); 30 unexplained.",
      "Card A, facturación 2097-02 (USD): the statement bills 10.5 in cuotas, the plans 12; -1.5 unexplained.",
    ]);
  });
});

describe("ledger integrity: keys a section holds", () => {
  const prefix = "vitest-dj1929-held:";
  const open = (key: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as { n: number }).n;
  afterAll(() => {
    db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE ?`).run(`${prefix}%`);
  });

  it("a held key stays open, a key neither found nor held is resolved", () => {
    const held = `${prefix}held`;
    const gone = `${prefix}gone`;
    for (const key of [held, gone]) insertAppMessage("notification", "vitest", "vitest", { conditionKey: key });
    const sections = [
      {
        section: "dj1929" as const,
        prefixes: [prefix],
        run: () => ({ section: "dj1929" as const, checked: 1, findings: [], held: [held] }),
      },
    ];
    const r = runLedgerIntegrityCheck({ dryRun: false }, sections);
    expect(r.resolved).toEqual([gone]);
    expect(open(held)).toBe(1);
    expect(open(gone)).toBe(0);
  });
});
