/**
 * A withdrawal's or a transfer's mail read before the bank lists the money writes the row and records that it did
 * (`fintual_synthetic_retiro_transfers`, `transfer_notice_movements`); read after, it finds the bank's row and
 * records nothing. Once the bank has listed the money, no reader's answer may depend on which of the two happened.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BankAccountMovementsPayload, TransferNotice } from "nw-tracker-contracts";
import { applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { mailUnconfirmedSql } from "./bankListedMovements.js";
import { applyBankTransferNotices } from "./bankTransferNotices.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { sumClpThroughBankPostedDate } from "./checkingCartolaBalances.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { settleSplitRetiros } from "./fintualSplitRetiros.js";
import { rolledBack } from "./ingestReceiver.js";
import { bankPrintedText } from "./mirrorCounterparts.js";
import { mirrorLegName } from "./mirrorLegName.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { fintualRetiroPaid, goalBoughtLongAgo } from "./test/brokerNotificationFixtures.js";
import { transferBankEvidence } from "./transferBankEvidence.js";

const GOAL = "Vitest Registro Retiro";
const NUMBER = "9900990088";

/** A withdrawal: its day in March 2097, its pesos, and how many days later the bank files it. */
type Retiro = { day: number; amount: number; after: 0 | 1 };

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: new Date("2097-04-20T15:00:00.000Z") }));
afterEach(() => void vi.useRealTimers());

const iso = (day: number) => `2097-03-${String(day).padStart(2, "0")}`;

function permutations<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

/** What every reader of the two records answers after the documents came in this order; no ids. */
function readersAfter(retiros: readonly Retiro[], order: readonly (number | "listing")[]) {
  try {
    return rolledBack(() => {
      const bank = checkingAccountId();
      const goal = goalBoughtLongAgo(declareFintualGoal({ goalId: "990088001", name: GOAL, fundName: "Vitest Fund", publicSerie: 990088, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId);
      db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(bank);
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(bank, NUMBER);
      const mail = (r: Retiro, i: number) =>
        fintualRetiroPaid({ goal: GOAL, amount_clp: r.amount, units: "10.5", at: `${iso(r.day)}T16:00:00.000Z`, destination_account: NUMBER, message_id: `<vitest-record-${i}@example.com>` });
      const send = (i: number) => applyBrokerNotifications({ broker: "fintual", notifications: [mail(retiros[i]!, i)] });
      const list = () =>
        applyFetchedBankAccountMovements(
          {
            account: { issuer: "santander", product: "checking", currency: "clp" },
            movements: [
              { date: "2097-03-01", amount: -1_000 },
              ...retiros.map((r) => ({ date: iso(r.day + r.after), amount: r.amount })),
            ].map((r, i) => ({ ...r, currency: "clp", description: `Vitest fila ${i}`, document_no: String(i) })),
            rejected_rows: [],
          } as unknown as BankAccountMovementsPayload,
          "vitest-record-listing",
          new Date("2097-04-19T15:00:00.000Z")
        );
      for (const step of order) {
        if (step === "listing") list();
        else send(step);
      }
      const written = db.prepare(`SELECT COUNT(*) AS n FROM fintual_synthetic_retiro_transfers s JOIN movements m ON m.id = s.movement_id WHERE m.from_account_id = ?`).get(goal) as { n: number };
      const held = transferBankEvidence();
      const unconfirmed = db.prepare(`SELECT 1 FROM movements m WHERE m.id = ? AND (${mailUnconfirmedSql("m")})`);
      const rows = db.prepare(`SELECT id, occurred_on, amount_minor FROM movements WHERE from_account_id = ? ORDER BY occurred_on, amount_minor`).all(goal) as { id: number; occurred_on: string; amount_minor: number }[];
      const answers = {
        rows: rows.map((r) => ({
          day: r.occurred_on,
          amount: r.amount_minor,
          posted: bankPostedOn(r.id, bank),
          held: held(r.id, bank),
          unconfirmed: unconfirmed.get(r.id) != null,
          printed: bankPrintedText(r.id),
          name: mirrorLegName({ id: r.id, account_id: bank }),
        })),
        atBank: [10, 12, 14, 16, 18].map((d) => sumClpThroughBankPostedDate(bank, iso(d)) - sumClpThroughBankPostedDate(bank, "2097-02-28")),
        split: settleSplitRetiros().length,
        again: retiros.map((_, i) => send(i).planned.map((p) => p.state)),
        listedAgain: (list(), db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE (from_account_id = ? OR to_account_id = ? OR account_id = ?) AND occurred_on LIKE '2097-03-%'`).get(goal, bank, bank)),
      };
      return { answers, written: written.n };
    });
  } finally {
    clearAggregationCache();
  }
}

describe("the record of a row a mail wrote", () => {
  it("changes no reader's answer once the bank has listed the money", () => {
    const seen = new Set<number>();
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({ day: fc.constantFrom(11, 12, 13), amount: fc.constantFrom(150_000, 275_000), after: fc.constantFrom(0 as const, 1 as const) }), {
          minLength: 1,
          maxLength: 2,
          // Two equal withdrawals a day apart are the pairing's question, not the record's.
          selector: (r) => r.amount,
        }),
        (retiros) => {
          const orders = permutations<number | "listing">(["listing", ...retiros.map((_, i) => i)]);
          const [first, ...rest] = orders.map((o) => readersAfter(retiros, o));
          seen.add(first!.written);
          for (const r of rest) {
            seen.add(r.written);
            expect(r.answers).toEqual(first!.answers);
          }
        }
      ),
      { numRuns: 12 }
    );
    // Both ways happened: with the record and without it.
    expect(seen.has(0)).toBe(true);
    expect(Math.max(...seen)).toBeGreaterThan(0);
  });
});

/** A mailed transfer of the checking account with a third party: `out` a payment, else a credit. */
type Mailed = { out: boolean; after: 0 | 1 };
const MAILED_ON = "2097-04-16";

function mailedReadersAfter(transfers: readonly Mailed[], order: readonly (number | "listing")[]) {
  try {
    return rolledBack(() => {
      vi.setSystemTime(new Date("2097-04-17T23:00:00.000Z"));
      const bank = checkingAccountId();
      db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(bank);
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(bank, NUMBER);
      const own = { name: "Ana Rojas", rut: "11.111.111-1", bank: "Banco Santander", account_type: null, account_number: NUMBER, email: null };
      const other = { name: "Juan Perez", rut: null, bank: "Banco de Chile", account_type: null, account_number: null, email: null };
      const pesos = (i: number) => 41_237 + i;
      const notice = (t: Mailed, i: number): TransferNotice => ({
        message_id: `<vitest-record-notice-${i}@test>`,
        sent_at_chile: `${MAILED_ON} 11:0${i}`,
        subject: "Transferencia",
        kind: t.out ? "outgoing" : "incoming",
        date: MAILED_ON,
        amount: pesos(i),
        from: t.out ? own : other,
        to: t.out ? other : own,
        comment: null,
        scheduled: false,
      });
      const send = (i: number) => applyBankTransferNotices({ issuer: "santander", notices: [notice(transfers[i]!, i)] });
      const list = () =>
        applyFetchedBankAccountMovements(
          {
            account: { issuer: "santander", product: "checking", currency: "clp" },
            movements: [
              { date: "2097-04-10", amount: -1_000, description: "Vitest primera" },
              ...transfers.map((t, i) => ({
                date: t.after ? "2097-04-17" : MAILED_ON,
                amount: t.out ? -pesos(i) : pesos(i),
                description: t.out ? "Traspaso a Cuenta de Otro Banco" : "0099999999 TRANSF. JUAN PEREZ",
              })),
            ].map((r, i) => ({ ...r, currency: "clp", document_no: String(i) })),
            rejected_rows: [],
          } as unknown as BankAccountMovementsPayload,
          "vitest-record-notice-listing",
          new Date("2097-04-17T22:00:00.000Z")
        );
      for (const step of order) {
        if (step === "listing") list();
        else send(step);
      }
      const written = db.prepare(`SELECT COUNT(*) AS n FROM transfer_notice_movements WHERE message_id LIKE '<vitest-record-notice-%'`).get() as { n: number };
      const unconfirmed = db.prepare(`SELECT 1 FROM movements m WHERE m.id = ? AND (${mailUnconfirmedSql("m")})`);
      const read = () =>
        (
          db
            .prepare(`SELECT id, occurred_on, amount_minor FROM movements WHERE account_id = ? AND occurred_on LIKE '2097-04-%' ORDER BY amount_minor`)
            .all(bank) as { id: number; occurred_on: string; amount_minor: number }[]
        ).map((r) => ({
          day: r.occurred_on,
          amount: r.amount_minor,
          posted: bankPostedOn(r.id, bank),
          unconfirmed: unconfirmed.get(r.id) != null,
          printed: bankPrintedText(r.id),
          name: mirrorLegName({ id: r.id, account_id: bank }),
        }));
      const rows = read();
      const atBank = ["2097-04-15", MAILED_ON, "2097-04-17"].map((d) => sumClpThroughBankPostedDate(bank, d) - sumClpThroughBankPostedDate(bank, "2097-03-31"));
      transfers.forEach((_, i) => send(i));
      list();
      return { answers: { rows, atBank, again: read() }, written: written.n };
    });
  } finally {
    clearAggregationCache();
  }
}

describe("the record of a row a transfer mail wrote", () => {
  it("changes no reader's answer once the bank has listed the money", () => {
    const seen = new Set<number>();
    const mailed = fc.record({ out: fc.boolean(), after: fc.constantFrom(0 as const, 1 as const) });
    fc.assert(
      fc.property(fc.array(mailed, { minLength: 1, maxLength: 2 }), (transfers) => {
        const [first, ...rest] = permutations<number | "listing">(["listing", ...transfers.map((_, i) => i)]).map((o) => mailedReadersAfter(transfers, o));
        seen.add(first!.written);
        for (const r of rest) {
          seen.add(r.written);
          expect(r.answers).toEqual(first!.answers);
        }
      }),
      { numRuns: 12 }
    );
    expect(seen.has(0)).toBe(true);
    expect(Math.max(...seen)).toBeGreaterThan(0);
  });
});
