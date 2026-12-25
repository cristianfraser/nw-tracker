import { describe, expect, it } from "vitest";
import type { TransferNotice } from "nw-tracker-contracts";
import { normalizeRut } from "nw-tracker-contracts/formats/identifiers";
import { settleAutomaticMirrorPairs, undoAutomaticMirrorPair } from "./automaticMirrorSettle.js";
import { cartolaRowPurchaseKey } from "./bankRowFacts.js";
import { applyBankTransferNotices } from "./bankTransferNotices.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingMovement } from "./checkingCartolaParse.js";
import { db } from "./db.js";
import "./expenseAssignmentWrites.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { keyTarget, targetParams } from "./flows/flowKeyedAssignments.js";
import { FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX } from "./fintualNamedGoals.js";
import { rolledBack } from "./ingestReceiver.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { ownerRuts } from "./ownerRut.js";

/** Synthetic accounts and people in 1809, each case in a rolled-back transaction. */
const rut = (digits: number): string => {
  let [sum, factor] = [0, 2];
  for (let n = digits; n > 0; n = Math.floor(n / 10)) {
    sum += (n % 10) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const v = 11 - (sum % 11);
  return `${digits}${v === 11 ? "0" : v === 10 ? "k" : v}`;
};
const OWNER = rut(11_111_112);
const STRANGER = rut(22_222_223);
const FINTUAL = () => db.prepare(`SELECT value FROM broker_bank_identities WHERE broker = 'fintual' AND kind = 'rut'`).pluck().get() as string;
const printedRut = (r: string) => r.padStart(10, "0");
const TO_OTHER_BANK = "Transf. Internet a otro Bancos";
const AMOUNT = 76_543;
const SAVINGS_NUMBER = "880011";

let seq = 0;
function account(groupSlug: string, keyPrefix = "import:panel|"): number {
  const key = `${keyPrefix}vitest-auto-mirror-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(groupSlug);
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-auto-mirror-${seq}`, key, key).lastInsertRowid);
}
type World = { corriente: number; savings: number; fund: number };
const CORRIENTE_NUMBER = "990011";
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      const w = {
        corriente: account("cash_eqs__cuenta_corriente"),
        savings: account("cash_eqs__cuenta_ahorro_vivienda"),
        fund: account("brokerage_mutual_funds__fintual_risky_norris", FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX),
      };
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(w.corriente, CORRIENTE_NUMBER);
      db.prepare(`INSERT INTO transfer_counterparty_accounts (account_id, account_number) VALUES (?, ?)`).run(w.savings, SAVINGS_NUMBER);
      db.prepare(`DELETE FROM owner_identity WHERE kind = 'rut'`).run();
      db.prepare(`INSERT INTO owner_identity (kind, value) VALUES ('rut', ?)`).run(OWNER);
      clearAggregationCache();
      fn(w);
    });
  } finally {
    clearAggregationCache();
  }
};

const line = (day: string, amount: number, description: string, document_no = ""): ParsedCheckingMovement => ({
  occurred_on: day, amount_clp: amount, branch: "Agustinas", description, document_no,
});
/** A month's cartola. */
function cartola(accountId: number, movements: ParsedCheckingMovement[], month = "1809-02"): void {
  const logs: Parameters<typeof finishCartolaImportRun>[2] = [];
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
  const c = {
    source_file: `${month} cartola ${accountId}.xlsx`, period_month: month, period_from: `${month}-01`, period_to: last,
    saldo_inicial_clp: 900_000, saldo_final_clp: 900_000 + movements.reduce((s, m) => s + m.amount_clp, 0), movements, skipped: [], notes: [],
  };
  importCartolaList(accountId, [{ cartola: c, label: c.source_file }], {}, logs);
  finishCartolaImportRun(accountId, {}, logs);
  expect(logs.flatMap((l) => l.problems ?? [])).toEqual([]);
}
function row(accountId: number, day: string, amount: number, units: number | null = null, note = "vitest auto mirror"): number {
  return Number(
    db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, units_delta, note) VALUES (?, ?, 'clp', ?, ?, ?)`).run(accountId, amount, day, units, note).lastInsertRowid
  );
}
/** The mail of money that left the cuenta corriente. */
function mail(day: string, to: { rut: string | null; number: string }, amount = AMOUNT, n = 1): void {
  const party = (r: string | null, number: string) => ({ name: "Ana Rojas", rut: r, bank: null, account_type: null, account_number: number, email: null });
  const notice: TransferNotice = {
    message_id: `<vitest-auto-mirror-${day}-${to.number}-${n}@test>`, sent_at_chile: `${day} 1${n}:02`, subject: "Transferencia", kind: "outgoing",
    date: day, amount, from: party(OWNER, CORRIENTE_NUMBER), to: party(to.rut, to.number), comment: null, scheduled: false,
  };
  applyBankTransferNotices({ issuer: "santander", notices: [notice] });
}
const singles = (accountId: number) =>
  db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on > '1809-01-02' AND COALESCE(note, '') NOT LIKE 'import:cartola|anchor|%' ORDER BY id`).pluck().all(accountId) as number[];
const only = (accountId: number): number => {
  const ids = singles(accountId);
  expect(ids).toHaveLength(1);
  return ids[0]!;
};
const transfers = (w: World) =>
  db
    .prepare(
      `SELECT r.rule, m.from_account_id AS f, m.to_account_id AS t, m.occurred_on AS day FROM movements m JOIN automatic_mirror_rules r ON r.transfer_movement_id = m.id
       WHERE ? IN (m.from_account_id, m.to_account_id) ORDER BY m.occurred_on, m.id`
    )
    .all(w.corriente) as { rule: string; f: number; t: number; day: string }[];
const offered = (w: World) => listMirrorPairCandidates().filter((c) => c.out.account_id === w.corriente || c.in.account_id === w.corriente);
const settle = settleAutomaticMirrorPairs;
const TO_STRANGER = { rut: STRANGER, number: "777001" };
const toFund = () => ({ rut: FINTUAL(), number: "555001" });

describe("a pair a person linked by hand", () => {
  const link = (w: World, source: "manual" | "auto") =>
    db
      .prepare(
        `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
         VALUES (?, ?, ?, 'funded_deposit', ?, ?, ?, ?, ?)`
      )
      .run(...targetParams(keyTarget(cartolaRowPurchaseKey(only(w.corriente), w.corriente, "deposit")!, true)), movementFlowId(only(w.savings)), w.corriente, AMOUNT, AMOUNT, source);
  const linksOf = (w: World) => db.prepare(`SELECT link_source, portion, piece_seq, payment_clp, amortization_clp FROM flow_links WHERE account_id = ?`).all(w.corriente);

  it("converts across months, and an undo gives the link back and is not converted again", world((w) => {
    cartola(w.corriente, [line("1809-02-27", -AMOUNT, TO_OTHER_BANK)]);
    row(w.savings, "1809-03-31", AMOUNT);
    link(w, "manual");
    const before = linksOf(w);
    expect(offered(w).map((c) => [c.linked_by_hand, c.confidence, c.month_straddle])).toEqual([[true, "high", true]]);
    const made = settle().converted;
    expect(transfers(w)).toEqual([{ rule: "manual_link", f: w.corriente, t: w.savings, day: "1809-02-27" }]);
    expect(linksOf(w)).toEqual([]);
    undoAutomaticMirrorPair(made[0]!.transfer_movement_id);
    expect(linksOf(w)).toEqual(before);
    expect(settle().converted).toEqual([]);
  }));

  it("a link the matcher made is no answer", world((w) => {
    cartola(w.corriente, [line("1809-02-27", -AMOUNT, TO_OTHER_BANK)]);
    row(w.savings, "1809-03-31", AMOUNT);
    link(w, "auto");
    expect(settle().converted).toEqual([]);
    expect(offered(w).map((c) => [c.linked_by_hand, c.confidence])).toEqual([[false, "ambiguous"]]);
  }));
});

describe("a pair that names someone else", () => {
  const twoAccounts = (w: World) => {
    const vista = account("cash_eqs__cuenta_vista");
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', '990022', 'clp')`).run(vista);
    return { ...w, vista };
  };

  it("is not offered when the arriving line prints a stranger's RUT", world((w0) => {
    const w = twoAccounts(w0);
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    cartola(w.vista, [line("1809-02-10", AMOUNT, `${printedRut(STRANGER)} Transf. ANA ROJAS`)]);
    expect(offered(w)).toEqual([]);
  }));

  it("is not offered when the outgoing line's mail names a stranger, and is without the mail", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    row(w.savings, "1809-02-28", AMOUNT);
    expect(offered(w)).toHaveLength(1);
    mail("1809-02-10", TO_STRANGER);
    expect(offered(w)).toEqual([]);
  }));

  it("the bank's own-traspaso print wins over a mail that sits on the line", world((w0) => {
    const w = twoAccounts(w0);
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, "Traspaso Internet a Cuentamática")]);
    cartola(w.vista, [line("1809-02-10", AMOUNT, "Traspaso Internet desde Cta.Ct")]);
    mail("1809-02-10", TO_STRANGER);
    db.prepare(`INSERT OR IGNORE INTO movement_transfer_notices (movement_id, account_id, message_id) SELECT ?, ?, message_id FROM bank_transfer_notices WHERE to_rut = ?`).run(
      only(w.corriente), w.corriente, STRANGER
    );
    expect(offered(w).map((c) => c.own_traspaso)).toEqual([true]);
    settle();
    expect(transfers(w).map((t) => t.rule)).toEqual(["own_traspaso"]);
  }));
});

describe("a line that names the other account", () => {
  it("pairs a fund deposit, and one across a month end waits", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK), line("1809-02-27", -AMOUNT - 1, TO_OTHER_BANK)]);
    row(w.fund, "1809-02-11", AMOUNT, 3.5);
    row(w.fund, "1809-03-01", AMOUNT + 1, 3.5);
    expect(settle().converted).toEqual([]);
    mail("1809-02-10", toFund());
    mail("1809-02-27", toFund(), AMOUNT + 1, 2);
    settle();
    expect(transfers(w)).toEqual([{ rule: "named_counterpart", f: w.corriente, t: w.fund, day: "1809-02-10" }]);
    expect(offered(w).map((c) => c.month_straddle)).toEqual([true]);
  }));

  it("pairs a fund withdrawal by the RUT the arriving line prints", world((w) => {
    row(w.fund, "1809-02-09", -AMOUNT, -3.5);
    cartola(w.corriente, [line("1809-02-10", AMOUNT, `${printedRut(FINTUAL())} Transf. FINTUAL AGF`)]);
    settle();
    expect(transfers(w).map((t) => [t.rule, t.f, t.t])).toEqual([["named_counterpart", w.fund, w.corriente]]);
  }));

  it("keeps what a person filed on the line, and an undo gives both rows back for good", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    const inn = row(w.fund, "1809-02-11", AMOUNT, 3.5);
    mail("1809-02-10", toFund());
    const out = only(w.corriente);
    db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'vitest note')`).run(movementFlowId(out), w.corriente);
    const noteOf = (id: number) => db.prepare(`SELECT notes FROM flow_notes WHERE flow_id = ?`).pluck().get(movementFlowId(id));
    const mailsOf = (id: number) => db.prepare(`SELECT COUNT(*) FROM movement_transfer_notices WHERE movement_id = ?`).pluck().get(id);
    const [made] = settle().converted;
    expect([made?.out_movement_id, made?.in_movement_id]).toEqual([out, inn]);
    expect([noteOf(made!.transfer_movement_id), mailsOf(made!.transfer_movement_id)]).toEqual(["vitest note", 1]);
    const legs = undoAutomaticMirrorPair(made!.transfer_movement_id);
    expect([noteOf(legs.out_movement_id), mailsOf(legs.out_movement_id)]).toEqual(["vitest note", 1]);
    expect(settle()).toEqual({ converted: [], withdrawn: 0 });
  }));

  it("a row that a broker's deposit mail claimed waits: the claim goes with the row", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    const inn = row(w.fund, "1809-02-11", AMOUNT, 3.5);
    mail("1809-02-10", toFund());
    const columns = db.prepare(`SELECT name, type FROM pragma_table_info('broker_deposit_mail_claims') WHERE "notnull" = 1 OR name = 'movement_id'`).all() as { name: string; type: string }[];
    db.prepare(`INSERT INTO broker_deposit_mail_claims (${columns.map((c) => c.name).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(
      ...columns.map((c) => (c.name === "movement_id" ? inn : c.name.endsWith("_id") && c.type === "INTEGER" ? w.fund : c.type === "INTEGER" ? 1 : c.name === "broker" ? "fintual" : "1809-02-11"))
    );
    settle();
    expect(transfers(w)).toEqual([]);
  }));
});

describe("ownerRuts", () => {
  it("without a record, takes the one RUT the mails state as the client's, and none when they state two", world((w) => {
    db.prepare(`DELETE FROM owner_identity WHERE kind = 'rut'`).run();
    clearAggregationCache();
    db.prepare(`DELETE FROM bank_transfer_notices`).run();
    expect(ownerRuts()).toBeNull();
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    mail("1809-02-10", TO_STRANGER);
    expect([...ownerRuts()!]).toEqual([normalizeRut(OWNER)]);
    db.prepare(`INSERT INTO bank_transfer_notices (message_id, issuer, sent_at_chile, subject, kind, notice_date, amount, scheduled, from_rut, to_rut)
                VALUES ('<vitest-auto-mirror-two@test>', 'santander', '1809-02-11 10:00', 'Transferencia', 'outgoing', '1809-02-11', 5, 0, ?, ?)`).run(STRANGER, STRANGER);
    expect(ownerRuts()).toBeNull();
  }));
});
