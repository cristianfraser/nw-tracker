import { describe, expect, it } from "vitest";
import type { BankAccountStatementsPayload } from "nw-tracker-contracts";
import { applyBankTransferNotices } from "./bankTransferNotices.js";
import { applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { applyBankAccountStatements } from "./bankAccountStatementsApply.js";
import { listAutomaticMirrorPairs } from "./confirmedMirrorPairs.js";
import { db } from "./db.js";
import { recordBankListingRead } from "./bankDataCoverage.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId, finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingCartola, ParsedCheckingMovement } from "./checkingCartolaParse.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import "./expenseAssignmentWrites.js";
import { rolledBack } from "./ingestReceiver.js";
import { convertMirrorPairs, rejectMirrorPairs, unrejectMirrorPairs } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { sumClpThroughDate } from "./movementTransfer.js";
import { repointMovementReferences } from "./movementWrites.js";
import { settleAutomaticMirrorPairs, undoAutomaticMirrorPair } from "./automaticMirrorSettle.js";
import { READ_AFTER_ROWS } from "./test/listingFetch.js";

/** Two synthetic accounts of one bank in 1807, each case in a rolled-back transaction. */
const TO_VISTA = "Traspaso Internet a Cuentamática";
const FROM_CORRIENTE = "Traspaso Internet desde Cta.Ct";
const TO_CORRIENTE = "Traspaso Internet a Cta. Cte.";
const FROM_VISTA = "Traspaso Internet de Cuenta Vista";
const TO_OTHER_BANK = "Transf. Internet a otro Bancos";
const AMOUNT = 54_321;

function createAccount(kind: "cuenta_corriente" | "cuenta_vista", issuer = "vitestbank"): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(`cash_eqs__${kind}`) as { id: number };
  const n = (db.prepare(`SELECT COALESCE(MAX(id), 0) + 1 AS n FROM accounts`).get() as { n: number }).n;
  const key = `import:panel|vitest-own-traspaso-${n}`;
  const id = Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group.id, `vitest-own-traspaso-${n}`, key, key).lastInsertRowid
  );
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, ?, ?, 'clp')`).run(id, issuer, `9900${n}`);
  return id;
}

type Accounts = { corriente: number; vista: number };
const inRollback = (fn: (a: Accounts) => void) => () => {
  try {
    rolledBack(() => fn({ corriente: createAccount("cuenta_corriente"), vista: createAccount("cuenta_vista") }));
  } finally {
    clearAggregationCache();
  }
};

const mv = (day: string, amount: number, description: string, document_no = ""): ParsedCheckingMovement => ({
  occurred_on: day,
  amount_clp: amount,
  branch: "Principal",
  description,
  document_no,
});

/** The February 1807 cartola of an account. */
function cartola(account: number, movements: ParsedCheckingMovement[]): void {
  const c: ParsedCheckingCartola = {
    source_file: `1807-02 cartola ${account}.xlsx`,
    period_month: "1807-02",
    period_from: "1807-01-31",
    period_to: "1807-02-28",
    saldo_inicial_clp: 900_000,
    saldo_final_clp: 900_000 + movements.reduce((s, m) => s + m.amount_clp, 0),
    movements,
    skipped: [],
    notes: [],
  };
  const logs: Parameters<typeof finishCartolaImportRun>[2] = [];
  importCartolaList(account, [{ cartola: c, label: c.source_file }], {}, logs);
  finishCartolaImportRun(account, {}, logs);
  expect(logs.map((l) => l.problems ?? []).flat()).toEqual([]);
}

function listing(account: number, readOn: string, movements: ParsedCheckingMovement[]): void {
  importCheckingPartialMovements(account, movements.map(({ branch: _branch, ...m }) => m), READ_AFTER_ROWS);
  recordBankListingRead(account, readOn, ["1807-02-01", ...movements.map((m) => m.occurred_on)]);
}

const idsOf = (account: number) =>
  (db.prepare(`SELECT id FROM movements WHERE account_id = ? AND note NOT LIKE 'import:cartola|anchor|%' ORDER BY id`).all(account) as { id: number }[]).map((r) => r.id);
const transfers = (a: Accounts) =>
  db
    .prepare(`SELECT from_account_id AS f, to_account_id AS t, occurred_on AS day FROM movements WHERE from_account_id IN (?, ?) OR to_account_id IN (?, ?) ORDER BY id`)
    .all(a.corriente, a.vista, a.corriente, a.vista) as { f: number; t: number; day: string }[];
const state = (a: Accounts) => ({
  transfers: transfers(a),
  singles: idsOf(a.corriente).length + idsOf(a.vista).length,
  balances: [a.corriente, a.vista].map((id) => sumClpThroughDate(id, "1807-02-28")),
});
const mine = (a: Accounts) => listMirrorPairCandidates().filter((c) => c.out.account_id === a.corriente || c.out.account_id === a.vista);

const OUT = () => mv("1807-02-10", -AMOUNT, TO_VISTA);
const IN = () => mv("1807-02-10", AMOUNT, FROM_CORRIENTE);

describe("settleAutomaticMirrorPairs", () => {
  it("pairs a traspaso the bank prints on both sides, balances unchanged, marked automatic", inRollback((a) => {
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, [IN()]);
    const before = state(a).balances;
    expect(settleAutomaticMirrorPairs().converted).toHaveLength(1);
    expect(state(a)).toEqual({ transfers: [{ f: a.corriente, t: a.vista, day: "1807-02-10" }], singles: 0, balances: before });
    expect(listAutomaticMirrorPairs().filter((p) => p.out.account_id === a.corriente).map((p) => [p.out.amount, p.in.amount])).toEqual([[-AMOUNT, AMOUNT]]);
  }));

  it("reads the direction: two opposite traspasos of one amount and day are two pairs", inRollback((a) => {
    cartola(a.corriente, [OUT(), mv("1807-02-10", AMOUNT, FROM_VISTA)]);
    cartola(a.vista, [IN(), mv("1807-02-10", -AMOUNT, TO_CORRIENTE)]);
    settleAutomaticMirrorPairs();
    expect(transfers(a).map((t) => [t.f, t.t]).sort()).toEqual([[a.corriente, a.vista], [a.vista, a.corriente]].sort());
  }));

  it("a row the bank does not print as an own traspaso neither pairs nor competes", inRollback((a) => {
    cartola(a.corriente, [mv("1807-02-10", -AMOUNT, TO_OTHER_BANK), OUT()]);
    cartola(a.vista, [IN()]);
    const [other] = idsOf(a.corriente);
    settleAutomaticMirrorPairs();
    expect([transfers(a).length, idsOf(a.corriente)]).toEqual([1, [other]]);
  }));

  it("money sent to another bank that meets an equal arrival waits, and not as high confidence", inRollback((a) => {
    cartola(a.corriente, [mv("1807-02-10", -AMOUNT, TO_OTHER_BANK)]);
    cartola(a.vista, [IN()]);
    settleAutomaticMirrorPairs();
    expect(transfers(a)).toEqual([]);
    expect(mine(a).map((c) => [c.confidence, c.bank_prints_apart, c.own_traspaso])).toEqual([["ambiguous", true, false]]);
  }));

  it("two equal traspasos of one day are two pairs, in the order each statement lists them", inRollback((a) => {
    cartola(a.corriente, [OUT(), OUT()]);
    cartola(a.vista, [IN(), IN()]);
    const [outs, ins] = [idsOf(a.corriente), idsOf(a.vista)];
    expect(settleAutomaticMirrorPairs().converted.map((c) => [c.out_movement_id, c.in_movement_id])).toEqual([[outs[0], ins[0]], [outs[1], ins[1]]]);
  }));

  it("two equal traspasos of one day that their document numbers tell apart wait", inRollback((a) => {
    cartola(a.corriente, [mv("1807-02-10", -AMOUNT, TO_VISTA, "1"), mv("1807-02-10", -AMOUNT, TO_VISTA, "2")]);
    cartola(a.vista, [mv("1807-02-10", AMOUNT, FROM_CORRIENTE, "1"), mv("1807-02-10", AMOUNT, FROM_CORRIENTE, "2")]);
    settleAutomaticMirrorPairs();
    expect(transfers(a)).toEqual([]);
    expect(mine(a).map((c) => c.confidence)).toEqual(["ambiguous", "ambiguous"]);
  }));

  it("two outflows for one arrival wait", inRollback((a) => {
    cartola(a.corriente, [mv("1807-02-10", -AMOUNT, TO_VISTA, "1"), mv("1807-02-10", -AMOUNT, TO_VISTA, "2")]);
    cartola(a.vista, [IN()]);
    settleAutomaticMirrorPairs();
    expect(transfers(a)).toEqual([]);
  }));

  it("accounts of two banks wait", inRollback((a) => {
    const elsewhere = createAccount("cuenta_vista", "vitestbank2");
    cartola(a.corriente, [OUT()]);
    cartola(elsewhere, [IN()]);
    settleAutomaticMirrorPairs();
    expect(transfers(a)).toEqual([]);
  }));

  it("a row whose text is only a person's note is no evidence", inRollback((a) => {
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, []);
    db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', '1807-02-10', ?)`).run(a.vista, AMOUNT, FROM_CORRIENTE);
    settleAutomaticMirrorPairs();
    expect(transfers(a)).toEqual([]);
  }));

  it("either document first ends the same, and importing again changes nothing", () => {
    const end = (order: ("corriente" | "vista")[]) => {
      let result: unknown;
      inRollback((a) => {
        const load = { corriente: () => cartola(a.corriente, [OUT()]), vista: () => cartola(a.vista, [IN()]) };
        for (const which of order) {
          load[which]();
          settleAutomaticMirrorPairs();
        }
        const s = state(a);
        load.corriente();
        load.vista();
        expect(settleAutomaticMirrorPairs().converted).toEqual([]);
        expect(state(a)).toEqual(s);
        result = { ...s, transfers: s.transfers.map((t) => [t.f === a.corriente, t.t === a.vista, t.day]) };
      })();
      return result;
    };
    expect(end(["corriente", "vista"])).toEqual(end(["vista", "corriente"]));
  });

  it("a listing's traspaso pairs once its day is settled, and its cartola adds nothing after", inRollback((a) => {
    listing(a.corriente, "1807-02-10", [OUT()]);
    listing(a.vista, "1807-02-10", [IN()]);
    settleAutomaticMirrorPairs();
    // Read on the day itself: a second equal traspaso may still come.
    expect(transfers(a)).toEqual([]);
    listing(a.corriente, "1807-02-11", [OUT()]);
    listing(a.vista, "1807-02-11", [IN()]);
    expect(settleAutomaticMirrorPairs().converted).toHaveLength(1);
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, [IN()]);
    settleAutomaticMirrorPairs();
    expect([transfers(a).length, idsOf(a.corriente), idsOf(a.vista)]).toEqual([1, [], []]);
  }));

  it("a pair a person refused is not made, also when a refused row folds into another", inRollback((a) => {
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, [IN()]);
    const pair = { out_movement_id: idsOf(a.corriente)[0]!, in_movement_id: idsOf(a.vista)[0]! };
    rejectMirrorPairs([pair]);
    expect(settleAutomaticMirrorPairs().converted).toEqual([]);
    const kept = Number(
      db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on) VALUES (?, ?, 'clp', '1807-02-10')`).run(a.corriente, -AMOUNT).lastInsertRowid
    );
    repointMovementReferences(pair.out_movement_id, kept);
    expect(db.prepare(`SELECT out_movement_id AS o FROM movement_mirror_pair_rejections WHERE in_movement_id = ?`).all(pair.in_movement_id)).toEqual([{ o: kept }]);
  }));

  it("a row a person filed waits; the category «internal transfer» does not hold it and does not outlive it", inRollback((a) => {
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, [IN()]);
    const flow = (id: number) => (db.prepare(`SELECT flow_id AS f FROM movements WHERE id = ?`).get(id) as { f: number }).f;
    const inFlow = flow(idsOf(a.vista)[0]!);
    db.prepare(`INSERT INTO flow_income_overrides (flow_id, is_excluded) VALUES (?, 1)`).run(inFlow);
    expect(settleAutomaticMirrorPairs().converted).toEqual([]);
    db.prepare(`DELETE FROM flow_income_overrides WHERE flow_id = ?`).run(inFlow);
    db.prepare(
      `INSERT INTO flow_categories (flow_id, account_id, category_id) SELECT ?, ?, id FROM cc_expense_categories WHERE slug = 'checking_internal_transfer'`
    ).run(flow(idsOf(a.corriente)[0]!), a.corriente);
    const [made] = settleAutomaticMirrorPairs().converted;
    expect(db.prepare(`SELECT 1 FROM flow_categories WHERE flow_id = ?`).get(flow(made!.transfer_movement_id))).toBeUndefined();
  }));

  it("the bank's mail of the move dates it, whether the rows are one transfer yet or not, and an ATM withdrawal of the amount keeps its day", () => {
    const run = (mailFirst: boolean) => {
      let seen: unknown;
      inRollback((a) => {
        cartola(a.corriente, [mv("1807-02-10", -AMOUNT, "Giro Cajero Automatico"), OUT()]);
        cartola(a.vista, [IN()]);
        const numberOf = (id: number) => (db.prepare(`SELECT number AS n FROM bank_account_numbers WHERE account_id = ?`).get(id) as { n: string }).n;
        const party = (id: number) => ({ name: "Ana Rojas", rut: null, bank: null, account_type: null, account_number: numberOf(id), email: null });
        const mail = () =>
          applyBankTransferNotices({
            issuer: "santander",
            notices: [
              {
                message_id: "<vitest-own-traspaso@test>", sent_at_chile: "1807-02-09 15:02", subject: "Transferencia", kind: "between_own_products",
                date: "1807-02-09", amount: AMOUNT, from: party(a.corriente), to: party(a.vista), comment: null, scheduled: false,
              },
            ],
          });
        if (mailFirst) mail();
        expect(settleAutomaticMirrorPairs().converted).toHaveLength(1);
        mail(); // The settle of a later run, which pairs again what it finds.
        seen = db
          .prepare(
            `SELECT m.account_id IS NULL AS transfer, m.occurred_on, (SELECT COUNT(*) FROM movement_transfer_notices n WHERE n.movement_id = m.id) AS sides
             FROM movements m WHERE ? IN (m.account_id, m.from_account_id) AND m.occurred_on > '1807-02-01' ORDER BY transfer`
          )
          .all(a.corriente);
      })();
      return seen;
    };
    const expected = [
      { transfer: 0, occurred_on: "1807-02-10", sides: 0 },
      { transfer: 1, occurred_on: "1807-02-09", sides: 2 },
    ];
    expect(run(true)).toEqual(expected);
    expect(run(false)).toEqual(expected);
  });
});

describe("the imports settle own traspasos themselves", () => {
  const numberOf = (account: number) => (db.prepare(`SELECT number FROM bank_account_numbers WHERE account_id = ?`).get(account) as { number: string }).number;
  const statement = (account: number, product: "checking" | "demand_deposit", movement: ParsedCheckingMovement): BankAccountStatementsPayload => ({
    account: { issuer: "santander", product, number: numberOf(account) },
    force_reimport: false,
    statements: [
      {
        document: `1807-02 ${product}.pdf`,
        period_month: "1807-02",
        period_from: "1807-01-31",
        period_to: "1807-02-28",
        opening_balance: 900_000,
        closing_balance: 900_000 + movement.amount_clp,
        month_closing_balances: null,
        movements: [{ date: movement.occurred_on, branch: movement.branch, description: movement.description, document_no: "", amount: movement.amount_clp }],
        skipped_rows: [],
        notes: [],
      },
    ],
    unreadable: [],
  });

  it("a cartola import pairs, says so, and importing it again changes nothing", inRollback(() => {
    const a = { corriente: createAccount("cuenta_corriente", "santander"), vista: createAccount("cuenta_vista", "santander") };
    applyBankAccountStatements(statement(a.corriente, "checking", OUT()));
    expect(transfers(a)).toEqual([]);
    const details = applyBankAccountStatements(statement(a.vista, "demand_deposit", IN()));
    expect(details.report.some((l) => l.includes("paired by themselves"))).toBe(true);
    const after = state(a);
    expect(after.transfers).toHaveLength(1);
    applyBankAccountStatements(statement(a.vista, "demand_deposit", IN()));
    applyBankAccountStatements(statement(a.corriente, "checking", OUT()));
    expect(state(a)).toEqual(after);
  }));

  it("a fetched listing pairs, and fetching it again changes nothing", inRollback(() => {
    const corriente = checkingAccountId();
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency)
      SELECT ?, 'santander', '990011', 'clp' WHERE NOT EXISTS (SELECT 1 FROM bank_account_numbers WHERE account_id = ?)`).run(corriente, corriente);
    const vista = createAccount("cuenta_vista", "santander");
    cartola(vista, [IN()]);
    const made = () => db.prepare(`SELECT id FROM movements WHERE from_account_id = ? AND to_account_id = ?`).all(corriente, vista);
    const fetchListing = () =>
      applyFetchedBankAccountMovements(
        {
          account: { issuer: "santander", product: "checking", currency: "clp" },
          movements: [
            { date: "1807-02-05", description: "Compra", amount: -1_000, currency: "clp", document_no: null, wire_reference: null },
            { date: "1807-02-10", description: TO_VISTA, amount: -AMOUNT, currency: "clp", document_no: null, wire_reference: null },
          ],
          rejected_rows: [],
        },
        "vitest own traspaso listing",
        new Date("1807-02-11T18:00:00Z")
      );
    fetchListing();
    const first = made();
    expect(first).toHaveLength(1);
    fetchListing();
    expect(made()).toEqual(first);
  }));
});

describe("undoAutomaticMirrorPair", () => {
  it("gives both rows back and refuses the pair: the next import leaves it, a restore makes it again", inRollback((a) => {
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, [IN()]);
    const before = state(a);
    const [made] = settleAutomaticMirrorPairs().converted;
    const pair = undoAutomaticMirrorPair(made!.transfer_movement_id);
    expect(state(a)).toEqual(before);
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, [IN()]);
    expect(settleAutomaticMirrorPairs().converted).toEqual([]);
    expect(state(a)).toEqual(before);
    unrejectMirrorPairs([pair]);
    expect(settleAutomaticMirrorPairs().converted).toHaveLength(1);
  }));

  it("a pair a person converted is not undone here", inRollback((a) => {
    cartola(a.corriente, [OUT()]);
    cartola(a.vista, [IN()]);
    const { converted } = convertMirrorPairs([{ out_movement_id: idsOf(a.corriente)[0]!, in_movement_id: idsOf(a.vista)[0]! }]);
    expect(() => undoAutomaticMirrorPair(converted[0]!.transfer_movement_id)).toThrow(/no transfer the app paired by itself/);
    expect(listAutomaticMirrorPairs().some((p) => p.out.account_id === a.corriente)).toBe(false);
  }));
});
