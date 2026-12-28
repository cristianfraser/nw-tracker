/**
 * Which debit paid a deposit may not depend on the order the bank's lines, the deposit and the bank's transfer mails
 * arrive in, nor on whether the expenses were looked at in between. Each example runs in a transaction that is rolled
 * back, on days of 2097 no fixture uses.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransferNotice } from "nw-tracker-contracts";
import { openAppMessageKeys } from "./appMessages.js";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { applyBankTransferNotices, settleBankTransferNotices } from "./bankTransferNotices.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { db } from "./db.js";
import { depositsWaitingForDebit } from "./depositDebitPairs.js";
import { confirmDepositLine, settleDepositTieConditions } from "./depositLineTies.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { buildFlowsExpensesPayload, loadFinalizedCheckingGastosLinesReadOnly } from "./flowsExpenses.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { rolledBack } from "./ingestReceiver.js";
import { rejectMirrorPairs } from "./movementMirrorConvert.js";
import { insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const NUMBER = "9900990066";
const OWNER = "11111112k";
const INSTITUTION = "990000019";
const AMOUNT = 2_345_100;
const NOW = "2097-06-28T15:00:00.000Z";
const ymd = (day: number) => `2097-06-${String(10 + day).padStart(2, "0")}`;

type Doc = { what: "debit" | "deposit"; day: number } | { what: "mail"; day: number; to: "institution" | "owner"; hour?: number } | { what: "read" };

const fundId = () => db.prepare(`SELECT id FROM accounts WHERE import_key = 'import:panel|kind=fund|key=demo_fondo'`).pluck().get() as number;

function sendMail({ day, to, hour = 11 }: { day: number; to: "institution" | "owner"; hour?: number }, n: number): void {
  const party = (rut: string | null, number: string) => ({ name: "Ana Rojas", rut, bank: null, account_type: null, account_number: number, email: null });
  const notice: TransferNotice = {
    message_id: `<vitest-debit-order-${n}@test>`, sent_at_chile: `${ymd(day)} ${hour}:00`, subject: "Transferencia", kind: "outgoing", date: ymd(day),
    amount: AMOUNT, from: party(null, NUMBER), to: party(to === "owner" ? OWNER : INSTITUTION, `55500${n}`), comment: null, scheduled: false,
  };
  applyBankTransferNotices({ issuer: "santander", notices: [notice] });
}

/** What the app says after the documents arrive in this order, without an id. */
function after<T = null>(docs: readonly Doc[], then?: () => T) {
  return rolledBack(() => {
    const checking = checkingAccountId();
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checking);
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checking, NUMBER);
    db.prepare(`DELETE FROM owner_identity WHERE kind = 'rut'`).run();
    db.prepare(`INSERT INTO owner_identity (kind, value) VALUES ('rut', ?)`).run(OWNER);
    db.prepare(`INSERT INTO transfer_counterparty_accounts (rut, account_id) VALUES (?, ?)`).run(INSTITUTION, fundId());
    clearAggregationCache();
    const debits: number[] = [];
    docs.forEach((doc, n) => {
      if (doc.what === "read") {
        buildFlowsExpensesPayload("clp");
        return;
      }
      if (doc.what === "mail") sendMail(doc, n);
      else if (doc.what === "deposit") insertMovement({ accountId: fundId(), amount: AMOUNT, currency: "clp", occurredOn: ymd(doc.day), note: "vitest debit order", evidence: APP_EVIDENCE });
      else {
        debits.push(doc.day);
        importCheckingPartialMovements(checking, [...debits].sort().map((day) => ({ occurred_on: ymd(day), amount_clp: -AMOUNT, description: "Transf. Internet a otro Bancos", document_no: "" })), { fetchedAt: new Date(NOW) });
      }
      settleBankTransferNotices();
      settleAutomaticMirrorPairs();
      syncExpenseLinksNow();
    });
    // With nothing new on file a settle writes nothing: a pair made, undone and made again would read the same below.
    const ledger = () => db.prepare(`SELECT id, occurred_on FROM movements ORDER BY id`).all();
    const settledLedger = ledger();
    settleBankTransferNotices();
    settleAutomaticMirrorPairs();
    expect(ledger()).toEqual(settledLedger);
    const answer = then?.() ?? null;
    syncExpenseLinksNow();
    return {
      answer,
      links: db
        .prepare(
          `SELECT l.link_source AS source, a.occurred_on AS debit, b.occurred_on AS deposit FROM flow_links l JOIN movements a ON a.flow_id = l.flow_id JOIN movements b ON b.flow_id = l.counterpart_flow_id
           WHERE a.occurred_on LIKE '2097-06-%' ORDER BY 1, 2, 3`
        )
        .all(),
      transfers: db.prepare(`SELECT occurred_on AS day FROM movements WHERE from_account_id = ? AND to_account_id = ? AND occurred_on LIKE '2097-06-%' ORDER BY 1`).all(checking, fundId()),
      lines: loadFinalizedCheckingGastosLinesReadOnly()
        .filter((l) => l.expense_month === "2097-06")
        .map((l) => `${l.occurred_on} ${l.category_slug} ${l.amount_clp}`)
        .sort(),
      waiting: classifyDepositsReconciliation()
        .rows.filter((r) => r.occurred_on.startsWith("2097-06") && r.account_id === fundId())
        .map((r) => `${r.occurred_on} ${r.status} ${r.lines.map((l) => l.occurred_on).sort().join(",")}`)
        .sort(),
    };
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  clearAggregationCache();
});

const debit = (day: number): Doc => ({ what: "debit", day });
const deposit = (day: number): Doc => ({ what: "deposit", day });
const mail = (day: number, to: "institution" | "owner", hour?: number): Doc => ({ what: "mail", day, to, hour });
const read: Doc = { what: "read" };
const spent = `${ymd(1)} unclassified ${AMOUNT}`;

describe("the debit that paid a deposit", () => {
  it("is found when the expenses were read before the deposit arrived", () => {
    const left = after([debit(1), read, deposit(1)]);
    expect(left).toEqual(after([deposit(1), debit(1), read]));
    expect(left.links).toEqual([{ source: "auto", debit: ymd(1), deposit: ymd(1) }]);
    expect(left.lines).toEqual([`${ymd(1)} deposits ${AMOUNT}`]);
  });

  it("is either of two that nothing tells apart, and no one is asked", () => {
    const docs = [debit(1), read, deposit(1), debit(1)];
    const either = after(docs);
    expect(either).toEqual(after([debit(1), debit(1), deposit(1)]));
    expect(either).toEqual(after([deposit(1), debit(1), read, debit(1)]));
    expect(either.links).toEqual([{ source: "auto", debit: ymd(1), deposit: ymd(1) }]);
    expect(either.lines).toEqual([`${ymd(1)} deposits ${AMOUNT}`, spent]);
    expect(either.waiting.filter((w) => w.includes("unlinked"))).toEqual([]);
  });

  it("is a person's to say between two of other days, and their answer links it", () => {
    const docs = [debit(1), read, deposit(2), debit(2)];
    const tied = after(docs);
    expect(tied).toEqual(after([debit(1), debit(2), deposit(2)]));
    expect([tied.links, tied.transfers, tied.lines]).toEqual([[], [], [spent, `${ymd(2)} unclassified ${AMOUNT}`]]);
    expect(tied.waiting).toEqual([`${ymd(2)} unlinked_for_person ${ymd(1)},${ymd(2)}`]);

    const answered = after(docs, () => {
      const [asked] = [...depositsWaitingForDebit()].filter(([, debits]) => debits.every((d) => d.occurred_on <= ymd(2)));
      confirmDepositLine(asked![0], asked![1].find((d) => d.occurred_on === ymd(2))!.id);
    });
    expect(answered.lines.filter((l) => l === spent)).toHaveLength(1);
    expect(answered.waiting.filter((w) => w.includes("unlinked"))).toEqual([]);
  });

  it("is said in «Needs attention» once no other line can come, until it is answered", () => {
    const open = () => openAppMessageKeys("deposit-line-tie:");
    const before = open();
    const added = () => open().filter((k) => !before.includes(k));
    after([debit(1), deposit(2), debit(2)], () => {
      const [asked] = [...depositsWaitingForDebit()].filter(([, debits]) => debits.every((d) => d.occurred_on >= ymd(1)));
      const key = `deposit-line-tie:${asked![0]}`;
      settleDepositTieConditions(ymd(4));
      expect(added()).toEqual([]);
      settleDepositTieConditions(ymd(6));
      expect(added()).toEqual([key]);
      confirmDepositLine(asked![0], asked![1][0]!.id);
      expect(added()).toEqual([]);
    });
    after([debit(1), deposit(2), debit(2)], () => {
      settleDepositTieConditions("2097-09-30");
      expect(added()).toEqual([]);
      settleDepositTieConditions(ymd(6));
      expect(added()).toHaveLength(1);
      const [asked] = [...depositsWaitingForDebit()].filter(([, debits]) => debits.every((d) => d.occurred_on >= ymd(1)));
      rejectMirrorPairs([{ out_movement_id: asked![1][0]!.id, in_movement_id: asked![0] }]);
      syncExpenseLinksNow();
      expect(added()).toEqual([]);
    });
  });

  it("is the other line once a person refuses one", () => {
    const refused = after([deposit(1), debit(2), debit(3)], () => {
      const [asked] = [...depositsWaitingForDebit()].filter(([, debits]) => debits.every((d) => d.occurred_on > ymd(1)));
      const first = asked![1].find((d) => d.occurred_on === ymd(2))!;
      rejectMirrorPairs([{ out_movement_id: first.id, in_movement_id: asked![0] }]);
      expect(() => confirmDepositLine(asked![0], first.id)).toThrow(/not offered/);
    });
    expect(refused.links).toEqual([{ source: "auto", debit: ymd(3), deposit: ymd(1) }]);
    expect(refused.waiting.filter((w) => w.includes("for_person"))).toEqual([]);
  });

  it("stays a link by hand when its line is dated after the deposit", () => {
    const answered = after([deposit(1), debit(2), debit(3)], () => {
      const [asked] = [...depositsWaitingForDebit()].filter(([, debits]) => debits.every((d) => d.occurred_on >= ymd(2)));
      expect(confirmDepositLine(asked![0], asked![1].find((d) => d.occurred_on === ymd(2))!.id)).toEqual({ transfer_movement_id: null });
    });
    expect(answered.links).toEqual([{ source: "manual", debit: ymd(2), deposit: ymd(1) }]);
    expect(answered.lines).toEqual([`${ymd(2)} deposits ${AMOUNT}`, `${ymd(3)} unclassified ${AMOUNT}`]);
  });

  it("is not the one whose mail names the owner at another bank", () => {
    const left = after([deposit(1), debit(1), mail(1, "owner")]);
    expect([left.links, left.lines]).toEqual([[], [spent]]);
    expect(after([debit(1), mail(1, "owner"), read, deposit(1)])).toEqual(left);
    // Nothing else can have paid it, so a person is asked, and may say the mail is wrong.
    expect(left.waiting).toEqual([`${ymd(1)} unlinked_for_person ${ymd(1)}`]);
    const answered = after([deposit(1), debit(1), mail(1, "owner")], () => {
      const [asked] = [...depositsWaitingForDebit()].filter(([, debits]) => debits.every((d) => d.occurred_on === ymd(1)));
      confirmDepositLine(asked![0], asked![1][0]!.id);
    });
    expect(answered.lines).toEqual([`${ymd(1)} deposits ${AMOUNT}`]);
  });

  it("is the one the mail names when it can only be that line's mail; with a line to spare the mail says nothing", () => {
    const sure = after([deposit(3), debit(1), debit(3), mail(1, "owner"), mail(3, "institution")]);
    expect(sure.lines.filter((l) => l.includes("unclassified"))).toEqual([spent]);
    // The mail of the other one is not on file: which line this one is of, nothing says.
    expect(after([deposit(1), debit(1), debit(1), mail(1, "owner")]).waiting).toEqual([`${ymd(1)} unlinked_for_person ${ymd(1)},${ymd(1)}`]);
  });

  it("is the one of the mail that names it when each line has its mail: a later wire is never listed earlier, and two of one day are alike", () => {
    const ofDays = after([debit(1), debit(2), mail(1, "owner", 21), mail(1, "institution", 22), deposit(2)]);
    expect(ofDays.lines.filter((l) => l === spent)).toHaveLength(1);
    expect(ofDays.waiting.filter((w) => w.includes("unlinked"))).toEqual([]);
    expect(after([deposit(2), mail(1, "institution", 22), debit(1), read, mail(1, "owner", 21), debit(2)])).toEqual(ofDays);
    const alike = after([debit(1), debit(1), mail(1, "owner"), mail(1, "institution"), deposit(1)]);
    expect(alike.lines.filter((l) => l === spent)).toHaveLength(1);
    expect(alike.waiting.filter((w) => w.includes("unlinked"))).toEqual([]);
    expect(after([mail(1, "institution"), debit(1), deposit(1), debit(1), read, mail(1, "owner")])).toEqual(alike);
  });

  it("is the same in every order of the documents and of the reads between them", { timeout: 240_000 }, () => {
    const mails = fc.subarray([mail(1, "owner"), mail(1, "institution", 9), mail(1, "institution", 22), mail(2, "owner"), mail(2, "institution")], { maxLength: 3 });
    const lines = fc.array(fc.constantFrom(1, 1, 2), { minLength: 1, maxLength: 3 });
    const set = fc.tuple(lines, fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 2 }), mails);
    const arrivals = set.chain(([listed, days, sent]) => {
      const docs = [...listed.map(debit), ...days.map(deposit), ...sent];
      const order = fc.shuffledSubarray([...docs, read, read], { minLength: docs.length + 2 });
      return fc.record({ docs: fc.constant(docs), orders: fc.array(order, { minLength: 3, maxLength: 3 }) });
    });
    fc.assert(
      fc.property(arrivals, ({ docs, orders }) => {
        const wanted = after(docs);
        for (const order of orders) expect(after(order)).toEqual(wanted);
      }),
      { numRuns: 15 }
    );
  });
});
