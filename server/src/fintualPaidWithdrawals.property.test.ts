/**
 * A paid withdrawal whose mail names no account ends the same whatever order its mail, the bank's documents, a second
 * credit that fits and another withdrawal of the same pesos arrive in, with no mail sent again at the end. Each example runs in
 * a transaction that is rolled back, on days of 2097 no fixture uses.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerNotification } from "nw-tracker-contracts";
import { applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { fintualGoalById } from "./fintualGoals.js";
import { retryPaidWithdrawals } from "./fintualPaidWithdrawals.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { rolledBack } from "./ingestReceiver.js";
import { cuentaVistaAccountId } from "./movementBalanceCashAccounts.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { brokerNotification, fintualRetiroPaid, goalBoughtLongAgo } from "./test/brokerNotificationFixtures.js";

const GOAL = "Vitest Retiro Orden";
const NUMBER = "9900990077";
const AMOUNT = 1_345_678;
const NOW = "2097-04-02T15:00:00.000Z";
const day = (d: number) => `2097-03-${String(d).padStart(2, "0")}`;
const rut = () => (db.prepare(`SELECT value FROM broker_bank_identities WHERE broker = 'fintual' AND kind = 'rut'`).pluck().get() as string).padStart(10, "0");

type Doc =
  | { what: "mail"; day: number; id: string; destination?: string }
  /** A listing of checking that shows every credit of it so far. */
  | { what: "listing"; day: number }
  /** The same credit in the cuenta vista. */
  | { what: "vista"; day: number };

const paid = (d: Extract<Doc, { what: "mail" }>): BrokerNotification => ({
  ...fintualRetiroPaid({ goal: GOAL, amount_clp: AMOUNT, units: "92.3457", at: `${day(d.day)}T16:00:00.000Z`, destination_account: NUMBER, message_id: `<vitest-paid-${d.id}@test>` }),
  destination_account: d.destination ?? null,
});

/** The published prices that make every withdrawal of {@link AMOUNT} here a sale of the 11th. */
function publishPrices(goalId: string): void {
  const add = db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, ?, 'vitest')`);
  for (let d = 4; d <= 14; d += 1) add.run(fintualGoalById(goalId)!.seriesKey, day(d), Math.round((AMOUNT / 92.3457 + (d - 11) * 9) * 1e4) / 1e4);
}

/** What the ledger says of March once the documents arrived in this order; `rows` leaves the ids out. */
function after(docs: readonly Doc[], priced = false) {
  return rolledBack(() => {
    const goal = goalBoughtLongAgo(declareFintualGoal({ goalId: "990077001", name: GOAL, fundName: "Vitest Fund", publicSerie: 990077, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId);
    if (priced) publishPrices("990077001");
    const checking = checkingAccountId();
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checking);
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checking, NUMBER);
    const mails: BrokerNotification[] = [];
    const listed: number[] = [];
    for (const doc of docs) {
      if (doc.what === "mail") {
        mails.push(paid(doc));
        applyBrokerNotifications({ broker: "fintual", notifications: mails });
      } else if (doc.what === "listing") {
        listed.push(doc.day);
        const movements = [...listed].sort((a, b) => a - b).map((d) => ({ date: day(d), description: `${rut()} Transf.`, amount: AMOUNT, currency: "clp", document_no: null, wire_reference: null }));
        applyFetchedBankAccountMovements(
          { account: { issuer: "santander", product: "checking", currency: "clp", number: NUMBER }, movements, rejected_rows: [] },
          "vitest-paid-order.json",
          new Date(NOW)
        );
      } else {
        importCheckingPartialMovements(cuentaVistaAccountId(), [{ occurred_on: day(doc.day), amount_clp: AMOUNT, description: `${rut()} Transf.`, document_no: "" }], { fetchedAt: new Date(NOW) });
        retryPaidWithdrawals();
      }
    }
    const rows = () =>
      db
        .prepare(
          `SELECT m.occurred_on AS day, m.from_account_id IS NOT NULL AS paired, COALESCE(m.to_account_id, m.account_id) = ? AS checking, m.units_delta AS units, m.flow_kind AS kind, m.note AS note,
                  (SELECT t.message_id FROM movement_event_times t WHERE t.movement_id = m.id) AS mail,
                  (SELECT p.posted_on FROM movement_bank_postings p WHERE p.movement_id = m.id) AS posted,
                  (SELECT group_concat(k, '|') FROM (SELECT e.source_kind || ' ' || e.stated_on || ' ' || e.stated_amount_minor AS k FROM flow_evidence e WHERE e.flow_id = m.flow_id AND e.source_table = 'movements' ORDER BY 1)) AS evidence
           FROM movements m WHERE (COALESCE(m.account_id, m.to_account_id) IN (?, ?) OR m.from_account_id = ?) AND m.occurred_on LIKE '2097-03-%' AND m.amount_minor = ? ORDER BY 1, 2, 3, 4, 7`
        )
        .all(checking, checking, cuentaVistaAccountId(), goal, AMOUNT) as { day: string; paired: number; checking: number; units: number | null; mail: string | null }[];
    const end = rows();
    const ids = db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all();
    // Neither a retry nor the mails sent again have anything left to say.
    retryPaidWithdrawals();
    if (mails.length > 0) expect(applyBrokerNotifications({ broker: "fintual", notifications: mails }).written).toBe(0);
    expect(rows()).toEqual(end);
    expect(db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all()).toEqual(ids);
    return end;
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
});

const mail: Doc = { what: "mail", day: 12, id: "one" };
const credit: Doc = { what: "listing", day: 13 };

describe("a paid withdrawal whose mail names no account", () => {
  it("takes its credit when the bank's document comes after the mail, with no mail sent again", () => {
    const end = after([mail, credit]);
    expect(end).toEqual(after([credit, mail]));
    expect(end.map((r) => [r.paired, r.checking, Math.abs(r.units ?? 0)])).toEqual([[1, 1, 92.3457]]);
  });

  it("gives it back, as the bank printed it, when a second credit is listed", () => {
    const never = after([credit, { what: "vista", day: 13 }]);
    expect(after([mail, credit, { what: "vista", day: 13 }])).toEqual(never);
    expect(never.map((r) => r.paired)).toEqual([0, 0]);
  });

  it("gives it back too when its sale has a row of its own, which goes with it", () => {
    const dated = after([mail, credit], true);
    expect(dated.map((r) => [r.day, r.paired, r.units == null ? null : Math.abs(r.units)])).toEqual([[day(11), 1, 92.3457], [day(12), 1, null]]);
    expect(after([mail, credit, { what: "vista", day: 13 }], true)).toEqual(after([credit, { what: "vista", day: 13 }]));
  });

  it("ends the same in every order of its mail, credits and other withdrawals", () => {
    const scene = fc.record({
      credits: fc.array(fc.record({ what: fc.constantFrom("listing" as const, "vista" as const), day: fc.integer({ min: 10, max: 19 }) }), { minLength: 1, maxLength: 2 }),
      priced: fc.boolean(),
      rival: fc.option(fc.record({ day: fc.integer({ min: 11, max: 14 }), destination: fc.constantFrom(undefined, NUMBER, "9990001111") }), { nil: undefined }),
    });
    fc.assert(
      fc.property(
        scene.chain(({ credits, rival, priced }) => {
          const docs: Doc[] = [mail, ...credits];
          if (rival != null) docs.push({ what: "mail", id: "two", day: rival.day, ...(rival.destination == null ? {} : { destination: rival.destination }) });
          // What a mail says was paid into this account the bank does list: a mail it contradicts is a person's to judge.
          if (rival?.destination === NUMBER) docs.push({ what: "listing", day: rival.day });
          return fc.tuple(fc.shuffledSubarray(docs, { minLength: docs.length }), fc.shuffledSubarray(docs, { minLength: docs.length }), fc.constant(priced));
        }),
        ([a, b, priced]) => {
          expect(after(a, priced)).toEqual(after(b, priced));
        }
      ),
      { numRuns: 60 }
    );
  }, 120_000);
});

describe("the withdrawals kept for the bank's documents", () => {
  it("are what the last send says of each mail", () => {
    rolledBack(() => {
      const one = { ...paid({ what: "mail", day: 12, id: "kept" }), goal_name: null };
      const kept = () => db.prepare(`SELECT amount_minor FROM fintual_paid_withdrawals WHERE message_id = ?`).pluck().all(one.message_id);
      applyBrokerNotifications({ broker: "fintual", notifications: [one] });
      expect(kept()).toEqual([AMOUNT]);
      applyBrokerNotifications({ broker: "fintual", notifications: [{ ...one, paid_to: "broker_balance", goal_name: GOAL }] });
      expect(kept()).toEqual([]);
      applyBrokerNotifications({ broker: "fintual", notifications: [brokerNotification({ kind: "cash_returned", subject: "Devolvimos tu saldo", occurred_at: one.occurred_at, message_id: one.message_id, amount: 10, currency: "clp" })] });
      expect(kept()).toEqual([10]);
    });
  });
});
