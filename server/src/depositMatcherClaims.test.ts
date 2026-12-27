import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { db } from "./db.js";
import {
  buildCheckingGastosLines,
  buildCheckingGastosLinesForAccounts,
} from "./flowsCheckingGastos.js";
import { depositsWaitingForDebit, pairDebitsWithDeposits, planDepositDebits } from "./depositDebitPairs.js";
import { loadDepositMatchCandidates, type DepositMatchCandidate } from "./checkingCartolaLoaders.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { loadFinalizedCheckingGastosLinesReadOnly } from "./flowsExpenses.js";
import { tryAutoLinkExpenseDepositLine } from "./expenseDepositLinks.js";
import { deleteDepositLinks, selectDepositLinks } from "./test/flowFixtures.js";

const PREFIX = "vitest-deposit-claims";
const WIRE = "Transf. Internet a otro Bancos";

let corrienteId: number | null = null;
let vistaId: number | null = null;
let ahorroId: number | null = null;
let fundId: number | null = null;
const movementIds: number[] = [];

function insertMovement(sql: string, ...args: unknown[]): number {
  const id = Number(db.prepare(sql).run(...args).lastInsertRowid);
  movementIds.push(id);
  stateListingFactsOfFixtures();
  return id;
}

function insertCartolaDebit(accountId: number, occurredOn: string, amountClp: number, idx: number): number {
  const note = `import:cartola|${occurredOn.slice(0, 7)}|401|${WIRE}|on:${occurredOn}|amt:${amountClp}|idx:${idx}`;
  return insertMovement(
    `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, ?)`,
    accountId,
    amountClp,
    occurredOn,
    note
  );
}

function insertDeposit(accountId: number, occurredOn: string, amountClp: number): number {
  return insertMovement(
    `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, ?)`,
    accountId,
    amountClp,
    occurredOn,
    `${PREFIX}-deposit`
  );
}

function insertTransfer(fromId: number, toId: number, occurredOn: string, amountClp: number): number {
  return insertMovement(
    `INSERT INTO movements (account_id, from_account_id, to_account_id, amount_minor, currency, occurred_on, note)
     VALUES (NULL, ?, ?, ?, 'clp', ?, ?)`,
    fromId,
    toId,
    amountClp,
    occurredOn,
    `${PREFIX}-transfer`
  );
}

beforeAll(() => {
  corrienteId = cartolaCashAccountIdOptional("cuenta_corriente");
  vistaId = cartolaCashAccountIdOptional("cuenta_vista");
  const leaf = db
    .prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_ahorro_vivienda'`)
    .get() as { id: number } | undefined;
  if (leaf) {
    ahorroId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, ?, ?)`)
        .run(leaf.id, "Vitest · ahorro", `${PREFIX}-ahorro`).lastInsertRowid
    );
  }
  const fund = db
    .prepare(
      `SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE g.slug LIKE 'brokerage_mutual_funds__%' LIMIT 1`
    )
    .get() as { id: number } | undefined;
  fundId = fund?.id ?? null;
  return () => {
    if (ahorroId != null) {
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(ahorroId);
    }
  };
});

afterEach(() => {
  for (const id of movementIds.splice(0)) {
    deleteDepositLinks("deposit_movement_id = ?", id);
    db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
  }
});

describe("deposit pool: legs of a row between two accounts", () => {
  it("leaves out a transfer's to-leg, whichever account the money left", () => {
    if (corrienteId == null || ahorroId == null || fundId == null) return;
    insertTransfer(corrienteId, ahorroId, "2099-05-31", 123_451);
    insertTransfer(fundId, ahorroId, "2099-05-31", 123_452);
    const pool = loadDepositMatchCandidates().filter((d) => d.account_id === ahorroId);
    expect(pool.some((d) => d.amount_clp === 123_451)).toBe(false);
    expect(pool.some((d) => d.amount_clp === 123_452)).toBe(false);
  });
});

describe("month-precision deposits are the fallback", () => {
  const ahorro: DepositMatchCandidate = {
    occurred_on: "2099-05-31",
    amount_clp: 123_453,
    account_id: 900_001,
    category_slug: "cuenta_ahorro_vivienda",
    group_slug: "cash_eqs",
    claim_key: "depositMatcherClaims-116",
    movement_id: null,
  };
  const abono: DepositMatchCandidate = {
    occurred_on: "2099-05-11",
    amount_clp: 123_453,
    account_id: 900_002,
    category_slug: "buda_clp",
    group_slug: "brokerage",
    claim_key: "depositMatcherClaims-123",
    movement_id: null,
  };
  const matched = (deposits: DepositMatchCandidate[]) =>
    pairDebitsWithDeposits([{ id: 1, account_id: 900_003, occurred_on: "2099-05-10", amount_clp: -123_453, description: WIRE }], deposits).byDebit.get(1);

  it("a wire with an investment deposit the next day pairs with it, not with the month's ahorro deposit", () => {
    expect(matched([ahorro, abono])).toBe(abono);
  });

  it("with no dated counterpart the wire still pairs with the ahorro deposit of its month", () => {
    expect(matched([ahorro])).toBe(ahorro);
  });
});

describe("a debit whose text does not let the app say it paid the deposit", () => {
  const deposit: DepositMatchCandidate = {
    occurred_on: "2099-05-11",
    amount_clp: 123_454,
    account_id: 900_002,
    category_slug: "buda_clp",
    group_slug: "brokerage",
    claim_key: "depositMatcherClaims-named",
    movement_id: null,
  };
  const debit = { id: 1, account_id: 900_003, occurred_on: "2099-05-10", amount_clp: -123_454, description: "0123456785 Transf a Buda" };
  const none = { ruledOut: () => false, names: () => false, offered: () => false, prints: () => false, refused: () => false, alikeDebits: () => false, alikeDeposits: () => false, position: () => 0 };

  it("pairs when it prints the deposit's institution, and is offered to a person when it prints anyone else", () => {
    expect([...pairDebitsWithDeposits([debit], [deposit], { ...none, names: () => true, prints: () => true }).byDebit.keys()]).toEqual([1]);
    const plan = pairDebitsWithDeposits([debit], [deposit], none);
    expect([plan.byDebit.size, plan.open.length, plan.unproved.map((q) => q.debits.map((d) => d.id))]).toEqual([0, 0, [[1]]]);
    expect(pairDebitsWithDeposits([debit], [deposit], { ...none, refused: () => true }).unproved).toEqual([]);
  });

  it("is no candidate at all once a person linked it to a bill", () => {
    if (corrienteId == null || ahorroId == null) return;
    const id = insertCartolaDebit(corrienteId, "2099-08-10", -123_456, 1);
    const paid = insertDeposit(ahorroId, "2099-08-31", 123_456);
    const matched = () => planDepositDebits().byDebit.get(id)?.movement_id;
    expect(matched()).toBe(paid);
    const entry = Number(db.prepare(`INSERT INTO expense_entries (amount_minor, currency, spent_on, category) VALUES (123456, 'clp', '2099-08-31', 'bills')`).run().lastInsertRowid);
    try {
      db.prepare(`INSERT INTO flow_links (flow_id, kind, counterpart_entry_id, link_source) SELECT flow_id, 'bill', ?, 'manual' FROM movements WHERE id = ?`).run(entry, id);
      expect(matched()).toBeUndefined();
      expect(depositsWaitingForDebit().has(paid)).toBe(false);
    } finally {
      db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(entry);
    }
  });
});

describe("a deposit is claimed once across the checking accounts", () => {
  function claimsOnAhorro(
    lines: ReturnType<typeof buildCheckingGastosLinesForAccounts>,
    debits: readonly number[]
  ): number[] {
    return lines
      .filter(
        (l) =>
          debits.includes(l.statement_line_id) &&
          (l.deposit_match ?? []).some((seg) => seg.account_id === ahorroId)
      )
      .map((l) => l.statement_line_id);
  }

  it("two debits of one deposit's pesos are a person's to tell apart, whichever account is asked", () => {
    if (corrienteId == null || vistaId == null || ahorroId == null) return;
    const deposit = insertDeposit(ahorroId, "2099-06-30", 123_454);
    const debits = [insertCartolaDebit(corrienteId, "2099-06-10", -123_454, 1), insertCartolaDebit(vistaId, "2099-06-03", -123_454, 1)];
    const both = [corrienteId, vistaId];
    expect(claimsOnAhorro(buildCheckingGastosLinesForAccounts(both, {}), debits)).toEqual([]);
    expect(both.flatMap((accountId) => claimsOnAhorro(buildCheckingGastosLines({ accountId }), debits))).toEqual([]);
    expect(depositsWaitingForDebit().get(deposit)?.map((d) => d.id).sort((a, b) => a - b)).toEqual(debits);
  });

  it("of debits their statement prints alike, the first it lists pays, whichever was written first and unless something is filed on one", () => {
    if (corrienteId == null || ahorroId == null) return;
    const insert = (idx: number) => insertCartolaDebit(corrienteId!, "2099-07-10", -123_458, idx);
    for (const order of [[1, 2, 3], [3, 2, 1], [2, 3, 1]]) {
      const byIdx = new Map(order.map((idx) => [idx, insert(idx)]));
      const deposits = [insertDeposit(ahorroId, "2099-07-31", 123_458), insertDeposit(ahorroId, "2099-07-31", 123_458)];
      const debits = [...byIdx.values()];
      const claims = () => claimsOnAhorro(buildCheckingGastosLinesForAccounts([corrienteId!], {}), debits).sort((a, b) => a - b);
      expect(claims()).toEqual([byIdx.get(1)!, byIdx.get(2)!].sort((a, b) => a - b));
      db.prepare(`INSERT INTO flow_notes (flow_id, portion, piece_seq, account_id, notes) SELECT flow_id, 'gastos', -1, ?, 'vitest' FROM movements WHERE id = ?`).run(corrienteId, byIdx.get(2));
      expect(claims()).toEqual([]);
      expect([...depositsWaitingForDebit().keys()]).toEqual(expect.arrayContaining(deposits));
      db.prepare(`DELETE FROM flow_notes WHERE flow_id = (SELECT flow_id FROM movements WHERE id = ?)`).run(byIdx.get(2));
      for (const id of movementIds.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    }
  });
});

describe("twin deposits are two claims", () => {
  function claimedMovementIds(debits: readonly number[]): Map<number, number[]> {
    const out = new Map<number, number[]>();
    for (const line of loadFinalizedCheckingGastosLinesReadOnly()) {
      if (!debits.includes(line.statement_line_id)) continue;
      const ids = (line.deposit_match ?? [])
        .filter((seg) => seg.account_id === ahorroId)
        .map((seg) => seg.movement_id)
        .filter((id): id is number => id != null);
      if (ids.length > 0) out.set(line.statement_line_id, ids);
    }
    return out;
  }
  function linkDebits(debits: readonly number[]): void {
    for (const line of loadFinalizedCheckingGastosLinesReadOnly()) {
      if (debits.includes(line.statement_line_id)) tryAutoLinkExpenseDepositLine(line);
    }
  }
  function linkedPurchaseKeys(depositId: number): string[] {
    return (
      selectDepositLinks("deposit_movement_id = ?", depositId)
    ).map((r) => r.purchase_key);
  }

  it("two debits of the twins' pesos claim one twin each, and both link", () => {
    if (corrienteId == null || ahorroId == null) return;
    const twinA = insertDeposit(ahorroId, "2099-09-30", 123_456);
    const twinB = insertDeposit(ahorroId, "2099-09-30", 123_456);
    const debit1 = insertCartolaDebit(corrienteId, "2099-09-08", -123_456, 1);
    const debit2 = insertCartolaDebit(corrienteId, "2099-09-15", -123_456, 2);

    const claims = claimedMovementIds([debit1, debit2]);
    expect(claims.get(debit1)).toHaveLength(1);
    expect(claims.get(debit2)).toHaveLength(1);
    expect([...claims.get(debit1)!, ...claims.get(debit2)!].sort((a, b) => a - b)).toEqual([twinA, twinB]);

    linkDebits([debit1, debit2]);
    expect(linkedPurchaseKeys(twinA)).toHaveLength(1);
    expect(linkedPurchaseKeys(twinB)).toHaveLength(1);
    expect(linkedPurchaseKeys(twinA)[0]).not.toBe(linkedPurchaseKeys(twinB)[0]);
  });

  it("one debit of two deposits nothing tells apart claims one, and of two on other days neither", () => {
    if (corrienteId == null || ahorroId == null) return;
    const twins = [insertDeposit(ahorroId, "2099-10-31", 123_457), insertDeposit(ahorroId, "2099-10-31", 123_457)];
    const debit = insertCartolaDebit(corrienteId, "2099-10-08", -123_457, 1);
    expect(claimedMovementIds([debit]).get(debit)).toEqual([twins[0]]);
    expect(twins.filter((id) => depositsWaitingForDebit().has(id))).toEqual([]);
    const apart = [insertDeposit(ahorroId, "2099-11-29", 123_459), insertDeposit(ahorroId, "2099-11-30", 123_459)];
    const other = insertCartolaDebit(corrienteId, "2099-11-08", -123_459, 1);
    expect(claimedMovementIds([other]).size).toBe(0);
    expect(apart.map((id) => depositsWaitingForDebit().get(id)?.map((d) => d.id))).toEqual([[other], [other]]);
  });

  it("a twin's claim identity is its movement row", () => {
    if (ahorroId == null) return;
    const twinA = insertDeposit(ahorroId, "2099-11-30", 123_458);
    const twinB = insertDeposit(ahorroId, "2099-11-30", 123_458);
    const pool = loadDepositMatchCandidates().filter((d) => d.account_id === ahorroId && d.amount_clp === 123_458);
    expect(pool.map((d) => d.movement_id).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([twinA, twinB]);
    expect(new Set(pool.map((d) => d.claim_key)).size).toBe(2);
  });
});
