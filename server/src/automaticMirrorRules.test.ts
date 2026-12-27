import { describe, expect, it } from "vitest";
import type { TransferNotice } from "nw-tracker-contracts";
import { SAVINGS_ROW_KINDS, savingsRowKindFields, type SavingsRowKind } from "nw-tracker-contracts/dto/savingsRows";
import { normalizeRut } from "nw-tracker-contracts/formats/identifiers";
import { settleAutomaticMirrorPairs, undoAutomaticMirrorPair } from "./automaticMirrorSettle.js";
import { recordBankListingRead } from "./bankDataCoverage.js";
import { cartolaRowPurchaseKey } from "./bankRowFacts.js";
import { applyBankTransferNotices, settleBankTransferNotices } from "./bankTransferNotices.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingMovement } from "./checkingCartolaParse.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { db } from "./db.js";
import "./expenseAssignmentWrites.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { keyTarget, targetParams } from "./flows/flowKeyedAssignments.js";
import { FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX } from "./fintualNamedGoals.js";
import { rolledBack } from "./ingestReceiver.js";
import { convertMirrorPairs, undoMirrorConversion } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { recordMovementEventTime } from "./movementEventTimes.js";
import { createMovementForAccount } from "./movementCreate.js";
import { ownerRuts } from "./ownerRut.js";
import { insertSavingsRow } from "./savingsRows.js";
import { READ_AFTER_ROWS } from "./test/listingFetch.js";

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
const CASH_DEPOSIT = "Deposito en efectivo";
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
  occurred_on: day, amount_clp: amount, branch: "Principal", description, document_no,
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
/** A savings row with its kind, `amount` signed. */
const savingsRow = (accountId: number, day: string, amount: number, kind: SavingsRowKind) =>
  insertSavingsRow({ accountId, amount, currency: "clp", occurredOn: day, note: "vitest auto mirror" }, kind);
const kindsOf = (accountId: number) => singles(accountId).map((id) => db.prepare(`SELECT flow_kind FROM movements WHERE id = ?`).pluck().get(id)).sort((a, b) => String(a ?? "").localeCompare(String(b ?? "")));
/** The mail of money that left the cuenta corriente for `other`, or came into it from there. */
function mail(day: string, other: { rut: string | null; number: string }, amount = AMOUNT, n = 1, kind: "outgoing" | "incoming" = "outgoing"): void {
  const party = (r: string | null, number: string) => ({ name: "Ana Rojas", rut: r, bank: null, account_type: null, account_number: number, email: null });
  const [mine, theirs] = [party(OWNER, CORRIENTE_NUMBER), party(other.rut, other.number)];
  const notice: TransferNotice = {
    message_id: `<vitest-auto-mirror-${day}-${other.number}-${n}@test>`, sent_at_chile: `${day} 1${n}:02`, subject: "Transferencia", kind,
    date: day, amount, from: kind === "outgoing" ? mine : theirs, to: kind === "outgoing" ? theirs : mine, comment: null, scheduled: false,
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
const TO_SAVINGS = { rut: OWNER, number: SAVINGS_NUMBER };
const TO_STRANGER = { rut: STRANGER, number: "777001" };
const toFund = () => ({ rut: FINTUAL(), number: "555001" });

/** The deposit link between the corriente's one line and the savings book's one row. */
const link = (w: World, source: "manual" | "auto") =>
  db
    .prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
       VALUES (?, ?, ?, 'funded_deposit', ?, ?, ?, ?, ?)`
    )
    .run(...targetParams(keyTarget(cartolaRowPurchaseKey(only(w.corriente), w.corriente, "deposit")!, true)), movementFlowId(only(w.savings)), w.corriente, AMOUNT, AMOUNT, source);

describe("a pair a person linked by hand", () => {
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

  it("is not offered for a known contact's credit while the owner's RUT is unknown", world((w0) => {
    const w = twoAccounts(w0);
    db.prepare(`DELETE FROM owner_identity WHERE kind = 'rut'`).run();
    db.prepare(`DELETE FROM bank_transfer_notices`).run();
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    cartola(w.vista, [line("1809-02-10", AMOUNT, `${printedRut(STRANGER)} Transf. ANA ROJAS`)]);
    clearAggregationCache();
    expect(offered(w)).toHaveLength(1);
    db.prepare(`INSERT INTO vendor_catalog (match_kind, pattern, display, source) VALUES ('rut', ?, 'Ana Rojas', 'user')`).run(STRANGER);
    clearAggregationCache();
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
  it("pairs a fund deposit, also across a month end up to five days apart, and a silent second line there still competes", world((w) => {
    cartola(w.corriente, [
      line("1809-02-10", -AMOUNT, TO_OTHER_BANK),
      line("1809-02-24", -AMOUNT - 1, TO_OTHER_BANK),
      line("1809-02-23", -AMOUNT - 2, TO_OTHER_BANK),
      line("1809-02-26", -AMOUNT - 3, TO_OTHER_BANK),
      line("1809-02-27", -AMOUNT - 3, TO_OTHER_BANK),
    ].sort((a, b) => a.occurred_on.localeCompare(b.occurred_on)));
    row(w.fund, "1809-02-11", AMOUNT, 3.5);
    for (const n of [1, 2, 3]) row(w.fund, "1809-03-01", AMOUNT + n, 3.5);
    expect(settle().converted).toEqual([]);
    mail("1809-02-10", toFund());
    mail("1809-02-24", toFund(), AMOUNT + 1, 2);
    mail("1809-02-23", toFund(), AMOUNT + 2, 3);
    mail("1809-02-26", toFund(), AMOUNT + 3, 4);
    settle();
    // 24 February to 1 March is five days, 23 February six.
    expect(transfers(w)).toEqual(["1809-02-10", "1809-02-24"].map((day) => ({ rule: "named_counterpart", f: w.corriente, t: w.fund, day })));
    expect(offered(w).map((c) => [c.out.amount, c.month_straddle])).toEqual([[-AMOUNT - 3, true]]);
  }));

  it("pairs a deposit its broker's mail booked, whose mail time goes with the transfer and back to the deposit", world((w) => {
    const stamp = () => db.prepare(`SELECT * FROM movement_event_times WHERE message_id = '<vitest-auto-mirror-time>'`).all() as { movement_id: number }[];
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    recordMovementEventTime(row(w.fund, "1809-02-11", AMOUNT, 3.5), "1809-02-11T15:00:00Z", "broker_mail", "<vitest-auto-mirror-time>");
    mail("1809-02-10", toFund());
    const rowOf = (id: number) => db.prepare(`SELECT account_id, amount_minor, currency, occurred_on, units_delta, note, flow_kind FROM movements WHERE id = ?`).get(id);
    const before = { line: rowOf(only(w.corriente)), deposit: rowOf(only(w.fund)), stamp: stamp() };
    const [made] = settle().converted;
    expect(transfers(w).map((t) => t.rule)).toEqual(["named_counterpart"]);
    expect(stamp()).toEqual([{ ...before.stamp[0], movement_id: made!.transfer_movement_id }]);
    const legs = undoAutomaticMirrorPair(made!.transfer_movement_id);
    expect(stamp()).toEqual([{ ...before.stamp[0], movement_id: legs.in_movement_id }]);
    expect({ line: rowOf(only(w.corriente)), deposit: rowOf(only(w.fund)) }).toEqual({ line: before.line, deposit: before.deposit });
  }));

  it("a broker's withdrawal keeps its mail time too, also into a peso checking account that has no cartola", world((w) => {
    const leaf = "cash_eqs__checking_accounts__vitest_wallet__clp";
    db.prepare(
      `INSERT INTO asset_groups (slug, label, parent_id, sort_order) SELECT ?, 'vitest wallet', id, 999 FROM asset_groups WHERE slug = 'cash_eqs__checking_accounts'`
    ).run(leaf);
    const cash = account(leaf);
    const holder = (message: string) => db.prepare(`SELECT movement_id FROM movement_event_times WHERE message_id = ?`).pluck().get(message);
    for (const [n, checking] of [w.corriente, cash].entries()) {
      const out = row(w.fund, "1809-02-10", -AMOUNT - n, -3.5);
      const message = `<vitest-auto-mirror-out-${n}>`;
      recordMovementEventTime(out, "1809-02-10T15:00:00Z", "broker_mail", message);
      const { converted } = convertMirrorPairs([{ out_movement_id: out, in_movement_id: row(checking, "1809-02-11", AMOUNT + n) }]);
      expect(holder(message)).toBe(converted[0]!.transfer_movement_id);
      const legs = undoMirrorConversion(converted[0]!.transfer_movement_id);
      expect(holder(message)).toBe(legs.restored_out_id);
    }
  }));

  it("two lines printed as transfers leave the pair to a person, whichever of them the mail sits on", () => {
    for (const second of ["1809-02-10", "1809-02-11"]) {
      world((w) => {
        cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK), line(second, -AMOUNT, TO_OTHER_BANK)]);
        row(w.fund, "1809-02-12", AMOUNT, 3.5);
        mail("1809-02-10", toFund());
        expect([settle().converted, offered(w).length], second).toEqual([[], 1]);
      })();
    }
  });

  it("the mail goes to the line printed as a transfer, not to an earlier bill of its amount, and pairs that line", world((w) => {
    cartola(w.corriente, [line("1809-02-08", -AMOUNT, "PAGO EN LINEA PREVIRED"), line("1809-02-09", -AMOUNT, TO_OTHER_BANK)]);
    row(w.fund, "1809-02-11", AMOUNT, 3.5);
    mail("1809-02-08", toFund());
    const printed = db.prepare(
      `SELECT e.stated_description FROM movement_transfer_notices t JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = t.movement_id WHERE t.account_id = ?`
    );
    expect(printed.pluck().all(w.corriente)).toEqual([TO_OTHER_BANK]);
    settle();
    expect(transfers(w)).toEqual([{ rule: "named_counterpart", f: w.corriente, t: w.fund, day: "1809-02-08" }]);
  }));

  it("pairs a fund withdrawal by the RUT the arriving line prints", world((w) => {
    row(w.fund, "1809-02-09", -AMOUNT, -3.5);
    cartola(w.corriente, [line("1809-02-10", AMOUNT, `${printedRut(FINTUAL())} Transf. FINTUAL AGF`)]);
    settle();
    expect(transfers(w).map((t) => [t.rule, t.f, t.t])).toEqual([["named_counterpart", w.fund, w.corriente]]);
  }));

  it("a fund row that moves no units, or moves them the other way, waits for a person", () => {
    for (const units of [null, 0, -3.5]) {
      world((w) => {
        cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
        row(w.fund, "1809-02-11", AMOUNT, units);
        mail("1809-02-10", toFund());
        settle();
        expect([transfers(w), offered(w).length], `${units} in`).toEqual([[], 1]);
      })();
      world((w) => {
        row(w.fund, "1809-02-09", -AMOUNT, units == null ? null : -units);
        cartola(w.corriente, [line("1809-02-10", AMOUNT, `${printedRut(FINTUAL())} Transf. FINTUAL AGF`)]);
        settle();
        expect([transfers(w), offered(w).length], `${units} out`).toEqual([[], 1]);
      })();
    }
  });

  it("a savings row that states no kind waits whatever its note says, and pairs once a person links it", () => {
    for (const note of ["Intereses", "Depósito"]) {
      world((w) => {
        cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
        row(w.savings, "1809-02-28", AMOUNT, null, note);
        mail("1809-02-10", TO_SAVINGS);
        settle();
        expect([transfers(w), offered(w).length], note).toEqual([[], 1]);
        link(w, "manual");
        settle();
        expect(transfers(w).map((t) => t.rule), note).toEqual(["manual_link"]);
      })();
    }
  });

  it("a savings deposit pairs by its kind; the bank's credits, an opening balance and a fee never do", () => {
    for (const kind of SAVINGS_ROW_KINDS) {
      world((w) => {
        const out = savingsRowKindFields(kind).side === "out";
        cartola(w.corriente, [line("1809-02-10", out ? AMOUNT : -AMOUNT, out ? `${printedRut(OWNER)} Transf. ANA ROJAS` : TO_OTHER_BANK)]);
        savingsRow(w.savings, "1809-02-28", out ? -AMOUNT : AMOUNT, kind);
        mail("1809-02-10", TO_SAVINGS, AMOUNT, 1, out ? "incoming" : "outgoing");
        settle();
        const pairs = kind === "deposit" || kind === "withdrawal";
        expect(transfers(w).map((t) => t.rule), kind).toEqual(pairs ? ["named_counterpart"] : []);
        // Not even a candidate a person could confirm by mistake.
        expect(offered(w), kind).toEqual([]);
        expect(settle(), kind).toEqual({ converted: [], withdrawn: 0 });
      })();
    }
  });

  it("a savings deposit still needs its account named, a transfer's print and its own month", () => {
    const made = (day: string, print: string, named: boolean) => {
      let n = 0;
      world((w) => {
        cartola(w.corriente, [line(day, -AMOUNT, print)]);
        savingsRow(w.savings, "1809-03-31", AMOUNT, "deposit");
        if (named) mail(day, TO_SAVINGS);
        settle();
        n = transfers(w).length;
      })();
      return n;
    };
    expect(made("1809-02-27", TO_OTHER_BANK, true)).toBe(0);
    expect(made("1809-02-10", "Giro en Cajero Automático", true)).toBe(0);
    expect(made("1809-02-10", TO_OTHER_BANK, false)).toBe(0);
  });

  it("a second savings row that fits withdraws the pair, one with no kind included, and each row keeps the kind it had", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    savingsRow(w.savings, "1809-02-28", AMOUNT, "deposit");
    mail("1809-02-10", TO_SAVINGS);
    expect(settle().converted).toHaveLength(1);
    row(w.savings, "1809-02-28", AMOUNT);
    expect(settle()).toEqual({ converted: [], withdrawn: 1 });
    expect(kindsOf(w.savings)).toEqual([null, "deposit"]);
    expect(kindsOf(w.corriente)).toEqual([null]);
  }));

  it("undoing a pair a person confirmed gives a row with no kind back with none", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    row(w.savings, "1809-02-28", AMOUNT);
    const [c] = offered(w);
    const { converted } = convertMirrorPairs([{ out_movement_id: c!.out.movement_id, in_movement_id: c!.in.movement_id }]);
    undoMirrorConversion(converted[0]!.transfer_movement_id);
    expect(kindsOf(w.savings)).toEqual([null]);
  }));

  it("a broker's peso cash row pairs by the kind its form asks for, and interest there does not", () => {
    for (const [kind, rules] of [["deposit", ["named_counterpart"]], ["savings_earnings", []]] as const) {
      world((w) => {
        const cash = account("cash_eqs__cash_savings__broker_clp__clp");
        db.prepare(`INSERT INTO transfer_counterparty_accounts (account_id, account_number) VALUES (?, '880022')`).run(cash);
        cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
        const made = createMovementForAccount(cash, { occurred_on: "1809-02-11", amount: AMOUNT, currency: "clp", flow_kind: kind });
        expect(made.ok).toBe(true);
        mail("1809-02-10", { rut: OWNER, number: "880022" });
        settle();
        expect(transfers(w).map((t) => t.rule), kind).toEqual(rules);
      })();
    }
  });

  /** A credit on the corriente that prints the owner's RUT, and an equal debit two days earlier on `others` accounts of another bank with a number on file. */
  const ownerCredit = (debit: string, others = 1, mailed = false) => {
    let seen: { made: number; offered: number } | null = null;
    world((w) => {
      const elsewhere = Array.from({ length: others }, () => account("cash_eqs__cuenta_vista"));
      elsewhere.forEach((id, n) => db.prepare(`INSERT INTO transfer_counterparty_accounts (account_id, account_number) VALUES (?, ?)`).run(id, `88100${n}`));
      cartola(elsewhere[0]!, [line("1809-02-08", -AMOUNT, debit)]);
      cartola(w.corriente, [line("1809-02-10", AMOUNT, `${printedRut(OWNER)} Transf. ANA ROJAS`)]);
      if (mailed) mail("1809-02-10", { rut: OWNER, number: "881000" }, AMOUNT, 1, "incoming");
      settle();
      seen = { made: transfers(w).length, offered: offered(w).length };
    })();
    return seen;
  };
  const CASH = "Giro en Cajero Automático";

  it("the owner's RUT on a credit names no account, not even the only one it could be: a person decides", () => {
    for (const others of [1, 2]) {
      for (const debit of [CASH, TO_OTHER_BANK]) expect(ownerCredit(debit, others), `${debit}, ${others}`).toEqual({ made: 0, offered: 1 });
    }
  });

  it("a credit whose mail names the account by its number pairs with a transfer out of it, never with cash or a purchase", () => {
    expect(ownerCredit(TO_OTHER_BANK, 2, true)).toEqual({ made: 1, offered: 0 });
    for (const debit of [
      CASH, "COMPRA SUPERMERCADO", "Comisión Transf. a otro Banco", "Traspaso a Línea de Crédito", "Traspaso a Tarjeta Crédito", "Transferencia Compra Webpay", "TEF Comisión", "Transf. devuelta",
    ]) expect(ownerCredit(debit, 1, true), debit).toEqual({ made: 0, offered: 1 });
  });

  it("a mail that sits on a cash withdrawal proves nothing", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, CASH)]);
    row(w.fund, "1809-02-11", AMOUNT, 3.5);
    mail("1809-02-10", toFund());
    settle();
    expect([transfers(w), offered(w).length]).toEqual([[], 1]);
  }));

  it("money back from the savings account waits: nothing names its origin", world((w) => {
    row(w.savings, "1809-02-28", -AMOUNT);
    cartola(w.corriente, [line("1809-02-10", AMOUNT, CASH_DEPOSIT)]);
    settle();
    expect([transfers(w), offered(w).length]).toEqual([[], 1]);
  }));

  it("money sent to an own account the app does not hold waits", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    row(w.savings, "1809-02-28", AMOUNT);
    mail("1809-02-10", { rut: OWNER, number: "880099" });
    settle();
    expect([transfers(w), offered(w)]).toEqual([[], []]);
  }));

  it("a silent second line that fits keeps the pair manual: the mail may sit on the wrong one", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK), line("1809-02-12", -AMOUNT, TO_OTHER_BANK)]);
    row(w.fund, "1809-02-13", AMOUNT, 3.5);
    mail("1809-02-10", toFund());
    settle();
    expect([transfers(w), offered(w).length]).toEqual([[], 1]);
  }));

  it("two lines listed alike that each have their mail are told apart: the pair is made once, and stays", () => {
    const made = (order: ("mails" | "cartola")[]) => {
      let out: unknown;
      world((w) => {
        for (const what of order) {
          if (what === "cartola") cartola(w.corriente, [line("1809-02-08", -AMOUNT, TO_OTHER_BANK), line("1809-02-08", -AMOUNT, TO_OTHER_BANK)]);
          else {
            mail("1809-02-08", { rut: OWNER, number: "555777" }, AMOUNT, 1);
            mail("1809-02-08", toFund(), AMOUNT, 2);
          }
        }
        row(w.fund, "1809-02-08", AMOUNT, 5);
        settleBankTransferNotices();
        settle();
        const ledger = () => db.prepare(`SELECT id, occurred_on FROM movements WHERE ? IN (account_id, from_account_id) ORDER BY id`).all(w.corriente);
        const before = ledger();
        for (let again = 0; again < 2; again++) {
          settleBankTransferNotices();
          expect(settle()).toEqual({ converted: [], withdrawn: 0 });
        }
        expect(ledger()).toEqual(before);
        out = [transfers(w).map((t) => [t.rule, t.day, t.t === w.fund]), singles(w.corriente).length];
      })();
      return out;
    };
    expect(made(["cartola", "mails"])).toEqual([[["named_counterpart", "1809-02-08", true]], 1]);
    expect(made(["mails", "cartola"])).toEqual(made(["cartola", "mails"]));
  });

  it("a second line that names someone else is no competitor", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK), line("1809-02-12", -AMOUNT, TO_OTHER_BANK)]);
    row(w.fund, "1809-02-13", AMOUNT, 3.5);
    mail("1809-02-10", toFund());
    mail("1809-02-12", TO_STRANGER, AMOUNT, 2);
    settle();
    expect(transfers(w).map((t) => t.day)).toEqual(["1809-02-10"]);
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

  it("a deposit mail's claim on the goal's row goes with it into the transfer and back", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    const inn = row(w.fund, "1809-02-11", AMOUNT, 3.5);
    mail("1809-02-10", toFund());
    db.prepare(`INSERT INTO broker_deposit_mail_claims (message_id, broker, movement_id, unlisted_mail_day, unlisted_window_end) VALUES ('<vitest-claim@test>', 'fintual', ?, '1809-02-10', '1809-02-11')`).run(inn);
    const claim = () => db.prepare(`SELECT movement_id, unlisted_mail_day AS waits_from FROM broker_deposit_mail_claims WHERE message_id = '<vitest-claim@test>'`).get();
    const [made] = settle().converted;
    expect(claim()).toEqual({ movement_id: made!.transfer_movement_id, waits_from: null });
    const legs = undoAutomaticMirrorPair(made!.transfer_movement_id);
    expect(claim()).toEqual({ movement_id: legs.in_movement_id, waits_from: "1809-02-11" });
  }));
});

describe("whatever comes first, the result is one", () => {
  const FITS = "1809-02-12";
  const steps = {
    first: (w: World) => {
      importCheckingPartialMovements(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK)], READ_AFTER_ROWS);
      recordBankListingRead(w.corriente, "1809-02-11", ["1809-02-01", "1809-02-10"]);
    },
    second: (w: World) => {
      importCheckingPartialMovements(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK), line(FITS, -AMOUNT, TO_OTHER_BANK)], READ_AFTER_ROWS);
      recordBankListingRead(w.corriente, "1809-02-13", ["1809-02-01", FITS]);
    },
    fund: (w: World) => void row(w.fund, "1809-02-13", AMOUNT, 3.5),
    mail: () => mail("1809-02-10", toFund()),
  };
  const run = (order: (keyof typeof steps)[]) => {
    let end: unknown;
    const seen: number[] = [];
    world((w) => {
      for (const s of order) {
        steps[s](w);
        // What the `transfer_notices_settle` task does after every import.
        settleBankTransferNotices("1809-02-10");
        settle();
        seen.push(transfers(w).length);
      }
      expect(settle()).toEqual({ converted: [], withdrawn: 0 });
      end = { transfers: transfers(w).map((t) => t.day), singles: [singles(w.corriente).length, singles(w.fund).length] };
    })();
    return { end, seen };
  };

  it("mail first or document first", () => {
    const paired = { transfers: ["1809-02-10"], singles: [0, 0] };
    for (const order of [["mail", "first", "fund"], ["first", "fund", "mail"], ["fund", "first", "mail"], ["fund", "mail", "first"]] as const) {
      expect(run([...order]).end, order.join()).toEqual(paired);
    }
  });

  it("a second fitting line listed later withdraws the pair, unrefused", () => {
    const waits = { transfers: [], singles: [2, 1] };
    const late = run(["first", "fund", "mail", "second"]);
    expect(late).toEqual({ end: waits, seen: [0, 0, 1, 0] });
    expect(run(["second", "fund", "mail"]).end).toEqual(waits);
    expect(run(["mail", "fund", "second"]).end).toEqual(waits);
  });

  it("a mail that re-dates the departure moves the pair to the row that fits then, once", world((w) => {
    // Filed on Monday the 13th; sent on Saturday the 11th, when the arrival of the 17th is out of reach and the one of the 12th is not.
    cartola(w.corriente, [line("1809-02-13", -AMOUNT, `${printedRut(FINTUAL())} Transf. FINTUAL AGF`)]);
    const early = row(w.fund, "1809-02-12", AMOUNT, 3.5);
    const late = row(w.fund, "1809-02-17", AMOUNT, 3.5);
    expect(settle().converted.map((c) => c.in_movement_id)).toEqual([late]);
    mail("1809-02-11", toFund());
    const again = settle();
    expect([again.withdrawn, again.converted.map((c) => c.in_movement_id)]).toEqual([1, [early]]);
    expect(transfers(w).map((t) => t.day)).toEqual(["1809-02-11"]);
    settleBankTransferNotices("1809-02-11");
    expect(settle()).toEqual({ converted: [], withdrawn: 0 });
  }));

  it("a withdrawn pair is still offered to a person", world((w) => {
    for (const s of ["first", "fund", "mail"] as const) steps[s](w);
    settle();
    steps.second(w);
    expect(settle().withdrawn).toBe(1);
    expect(offered(w)).toHaveLength(1);
    expect(db.prepare(`SELECT COUNT(*) FROM movement_mirror_pair_rejections WHERE out_movement_id = ?`).pluck().get(singles(w.corriente)[0])).toBe(0);
  }));
});

describe("equal rows against as many", () => {
  const twins = (w: World, docs: [string, string] = ["", ""]) => {
    cartola(w.corriente, docs.map((d) => line("1809-02-10", -AMOUNT, TO_OTHER_BANK, d)));
    const ins = [row(w.fund, "1809-02-11", AMOUNT, 3.5), row(w.fund, "1809-02-11", AMOUNT, 3.5)];
    mail("1809-02-10", toFund(), AMOUNT, 1);
    mail("1809-02-10", toFund(), AMOUNT, 2);
    return { outs: singles(w.corriente), ins };
  };

  it("pair in statement order, and once more changes nothing", world((w) => {
    const { outs, ins } = twins(w);
    const { converted } = settle();
    expect(converted.map((c) => [c.out_movement_id, c.in_movement_id])).toEqual([[outs[0], ins[0]], [outs[1], ins[1]]]);
    expect(settle()).toEqual({ converted: [], withdrawn: 0 });
    // A note written on one of the transfers later does not take the pairs apart.
    db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'vitest note')`).run(movementFlowId(converted[0]!.transfer_movement_id), w.corriente);
    expect(settle()).toEqual({ converted: [], withdrawn: 0 });
  }));

  it("wait when a person filed one of them, when a document number tells them apart, or when one was refused", () => {
    world((w) => {
      const { outs } = twins(w);
      db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'vitest note')`).run(movementFlowId(outs[0]!), w.corriente);
      expect(settle().converted).toEqual([]);
    })();
    world((w) => {
      twins(w, ["1", "2"]);
      expect(settle().converted).toEqual([]);
    })();
    world((w) => {
      twins(w);
      const [made] = settle().converted;
      undoAutomaticMirrorPair(made!.transfer_movement_id);
      expect(settle().converted).toEqual([]);
    })();
  });

  it("two lines for one arrival wait", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK), line("1809-02-10", -AMOUNT, TO_OTHER_BANK)]);
    row(w.fund, "1809-02-11", AMOUNT, 3.5);
    mail("1809-02-10", toFund(), AMOUNT, 1);
    mail("1809-02-10", toFund(), AMOUNT, 2);
    expect(settle().converted).toEqual([]);
  }));
});

describe("a pair a person made", () => {
  it("is never judged again", world((w) => {
    cartola(w.corriente, [line("1809-02-10", -AMOUNT, TO_OTHER_BANK), line("1809-02-12", -AMOUNT, TO_OTHER_BANK)]);
    const inn = row(w.savings, "1809-02-28", AMOUNT);
    const { converted } = convertMirrorPairs([{ out_movement_id: singles(w.corriente)[0]!, in_movement_id: inn }]);
    expect(settle()).toEqual({ converted: [], withdrawn: 0 });
    undoMirrorConversion(converted[0]!.transfer_movement_id);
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
