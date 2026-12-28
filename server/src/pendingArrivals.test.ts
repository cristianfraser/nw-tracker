import { minorAmountSql } from "./moneySql.js";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import type { BrokerNotification } from "nw-tracker-contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { db } from "./db.js";
import { syncWithdrawalRequestArrivals } from "./incomingWires.js";
import {
  applyFintualPendingArrivals,
  cancelPendingArrivalByHand,
  lateNotificationDay,
  listPendingArrivals,
  notifyLatePendingArrivals,
  pendingArrivalConditionKey,
  PENDING_ARRIVAL_LATE_TITLE,
} from "./pendingArrivals.js";
import { registerPendingArrivalRoutes } from "./routes/pendingArrivals.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

/**
 * Pending arrivals (`pendingArrivals.ts`): money asked for that has not landed — written from the
 * request mail, landed by the paid retiro's transfer, cancelled by its cancellation mail or by
 * hand, expired on a first import, notified when late. Synthetic accounts, numbers and mails only.
 */
const PREFIX = "<vitest-pa-";
const GOAL = "vitest PA Goal";
const BANK_NUMBER = "880012345601";
const USD_NUMBER = "880012345699";
const createdAccounts: number[] = [];
let goal = 0;
let bank = 0;
let balance = 0;
let usdBank = 0;
let seq = 0;

const mid = (tag: string) => `${PREFIX}${tag}-${++seq}@test>`;

function account(name: string, importKey: string | null): number {
  if (importKey) {
    const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as { id: number } | undefined;
    if (existing) return existing.id;
  }
  const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
  db.prepare(
    `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`
  ).run(group.id, name, importKey);
  const id = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
  createdAccounts.push(id);
  return id;
}

/** Fintual's «Pediste retirar …» as ingest reads it. */
function request(o: {
  at: string;
  amount: number;
  due: string;
  to?: "bank" | "broker_balance";
  goal?: string;
  destination?: string;
  message_id?: string;
}): BrokerNotification {
  const toBalance = o.to === "broker_balance";
  return brokerNotification({
    kind: "withdrawal_requested",
    subject: `Pediste retirar ${toBalance ? "desde" : "de"} ${o.goal ?? GOAL}`,
    occurred_at: o.at,
    goal_name: o.goal ?? GOAL,
    fund_name: "Fondo Sintético Serie A",
    amount: o.amount,
    currency: "clp",
    paid_to: toBalance ? "broker_balance" : "bank",
    destination_account: toBalance ? null : (o.destination ?? BANK_NUMBER),
    due_on: o.due,
    requested_at: o.at,
    cancel_until: null,
    amount_final: !toBalance,
    message_id: o.message_id ?? mid("req"),
  });
}

/** Fintual's «Solicitud de retiro cancelada». */
function cancellation(o: { at: string; amount: number; goal?: string; message_id?: string }): BrokerNotification {
  return brokerNotification({
    kind: "withdrawal_cancelled",
    subject: "Solicitud de retiro cancelada",
    occurred_at: o.at,
    goal_name: o.goal ?? GOAL,
    amount: o.amount,
    currency: "clp",
    requested_at: o.at,
    order_number: "1234567",
    message_id: o.message_id ?? mid("cancel"),
  });
}

/** A paid retiro's transfer goal → `to`, as the apply writes it. */
function transfer(to: number, amount: number, on: string): number {
  db.prepare(
    `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, ?, 'clp', ?, 'vitest-pa transfer')`
  ).run(goal, to, amount, on);
  return (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
}

function arrival(sourceRef: string) {
  return db.prepare(`SELECT *, ${minorAmountSql("amount_minor", "currency")} AS amount FROM pending_arrivals WHERE source = 'fintual_mail' AND source_ref = ?`).get(sourceRef) as
    | { id: number; state: string; landed_movement_id: number | null; resolved_by: string | null; from_account_id: number; to_account_id: number; amount: number; amount_final: number; expected_on: string }
    | undefined;
}

function openLateNotifications(id: number): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND kind = 'notification' AND resolved_at IS NULL`)
      .get(pendingArrivalConditionKey(id)) as { n: number }
  ).n;
}

function cleanup(): void {
  const ids = (db.prepare(`SELECT id FROM pending_arrivals WHERE source_ref LIKE ?`).all(`${PREFIX}%`) as { id: number }[]).map((r) => r.id);
  for (const id of ids) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(pendingArrivalConditionKey(id));
  db.prepare(`DELETE FROM pending_arrivals WHERE source_ref LIKE ?`).run(`${PREFIX}%`);
  db.prepare(`DELETE FROM incoming_wire_bookings WHERE request_message_id LIKE ?`).run(`${PREFIX}%`);
  db.prepare(`DELETE FROM broker_withdrawal_requests WHERE message_id LIKE ?`).run(`${PREFIX}%`);
  for (const a of createdAccounts) {
    db.prepare(`DELETE FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?`).run(a, a, a);
  }
}

beforeAll(() => {
  goal = account(GOAL, "import:fintual|cert|key=vitest-pa-goal");
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'fintual_goal', 'vitest-pa-goal')`).run(goal);
  db.prepare(`UPDATE accounts SET fund_series_key = 'fintual_goal_vitest-pa-goal' WHERE id = ?`).run(goal);
  bank = account("vitest PA Bank", null);
  usdBank = account("vitest PA Bank USD", null);
  balance = account("vitest Fintual CLP", "import:panel|kind=clp|key=fintual_clp");
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(bank, BANK_NUMBER);
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'vitest', ?, 'usd')`).run(usdBank, USD_NUMBER);
});

afterEach(cleanup);

afterAll(() => {
  cleanup();
  db.prepare(`DELETE FROM bank_account_numbers WHERE number IN (?, ?)`).run(BANK_NUMBER, USD_NUMBER);
  for (const a of createdAccounts.reverse()) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(a);
});

const TODAY = "2097-06-01";

describe("pending arrivals: written at import", () => {
  it("writes a request with its accounts resolved once, and a resend writes nothing", () => {
    const n = request({ at: "2097-06-02T15:00:00-04:00", amount: 250000, due: "2097-06-04" });
    const report = applyFintualPendingArrivals([n], [], TODAY);
    expect(report.written).toHaveLength(1);
    expect(arrival(n.message_id)).toMatchObject({ state: "pending", from_account_id: goal, to_account_id: bank, amount: 250000, amount_final: 1, expected_on: "2097-06-04" });
    const listed = listPendingArrivals(TODAY).find((a) => a.source_ref === n.message_id);
    expect(listed).toMatchObject({
      from_label: `${GOAL} · Fondo Sintético Serie A`,
      amount: { value: 250000, currency: "clp" },
      amount_final: true,
      requested_at: "2097-06-02T19:00:00.000Z",
      status: "pending",
    });
    expect(listPendingArrivals("2097-06-05").find((a) => a.source_ref === n.message_id)?.status).toBe("late");
    expect(applyFintualPendingArrivals([n], [], TODAY).written).toHaveLength(0);
  });

  it("writes a retiro to the Fintual balance into the balance account, amount not final", () => {
    const n = request({ at: "2097-06-02T15:00:00-04:00", amount: 100000, due: "2097-06-04", to: "broker_balance" });
    applyFintualPendingArrivals([n], [], TODAY);
    expect(arrival(n.message_id)).toMatchObject({ to_account_id: balance, amount_final: 0 });
  });

  it("writes nothing for an account it cannot resolve, and reports it", () => {
    const unknownGoal = request({ at: "2097-06-02T15:00:00-04:00", amount: 1000, due: "2097-06-04", goal: "vitest PA No Such Goal" });
    const unknownBank = request({ at: "2097-06-02T15:00:00-04:00", amount: 1000, due: "2097-06-04", destination: "880099999999" });
    const report = applyFintualPendingArrivals([unknownGoal, unknownBank], [], TODAY);
    expect(report.written).toHaveLength(0);
    expect(report.requires_manual.map((r) => r.message_id)).toEqual([unknownGoal.message_id, unknownBank.message_id]);
    expect(report.requires_manual[1]!.reason).toMatch(/not in bank_account_numbers/);
  });

  it("leaves an incomplete request out (the apply lists it as incomplete)", () => {
    const n = { ...request({ at: "2097-06-02T15:00:00-04:00", amount: 1000, due: "2097-06-04" }), due_on: null };
    expect(applyFintualPendingArrivals([n], [], TODAY).written).toHaveLength(0);
    expect(arrival(n.message_id)).toBeUndefined();
  });
});

describe("pending arrivals: landed by the paid retiro", () => {
  it("lands on the transfer of the same pesos paid on or after the request day, and never reopens", () => {
    const n = request({ at: "2097-06-02T15:00:00-04:00", amount: 250000, due: "2097-06-04" });
    applyFintualPendingArrivals([n], [], TODAY);
    const before = transfer(bank, 250000, "2097-06-01");
    const otherPesos = transfer(bank, 250001, "2097-06-03");
    expect(applyFintualPendingArrivals([n], [before, otherPesos], TODAY).landed).toHaveLength(0);
    const paid = transfer(bank, 250000, "2097-06-04");
    const report = applyFintualPendingArrivals([n], [paid], TODAY);
    expect(report.landed).toEqual([{ id: arrival(n.message_id)!.id, movement_id: paid }]);
    expect(arrival(n.message_id)).toMatchObject({ state: "landed", landed_movement_id: paid, resolved_by: "movement" });
    expect(listPendingArrivals(TODAY).some((a) => a.source_ref === n.message_id)).toBe(false);
    // Resent: still landed, the transfer stays its own.
    const again = applyFintualPendingArrivals([n], [paid], TODAY);
    expect(again.written).toHaveLength(0);
    expect(arrival(n.message_id)!.state).toBe("landed");
  });

  it("allows ±2 % only when the mail says the amount may vary", () => {
    const varying = request({ at: "2097-06-02T15:00:00-04:00", amount: 100000, due: "2097-06-04", to: "broker_balance" });
    applyFintualPendingArrivals([varying], [], TODAY);
    const tooFar = transfer(balance, 97900, "2097-06-04");
    expect(applyFintualPendingArrivals([varying], [tooFar], TODAY).landed).toHaveLength(0);
    const close = transfer(balance, 101900, "2097-06-04");
    expect(applyFintualPendingArrivals([varying], [close], TODAY).landed).toEqual([{ id: arrival(varying.message_id)!.id, movement_id: close }]);
  });

  it("pairs twins one to one in request order", () => {
    const first = request({ at: "2097-06-02T10:00:00-04:00", amount: 50000, due: "2097-06-03" });
    const second = request({ at: "2097-06-02T16:00:00-04:00", amount: 50000, due: "2097-06-04" });
    applyFintualPendingArrivals([first, second], [], TODAY);
    const a = transfer(bank, 50000, "2097-06-03");
    const b = transfer(bank, 50000, "2097-06-04");
    applyFintualPendingArrivals([first, second], [b, a], TODAY);
    expect(arrival(first.message_id)!.landed_movement_id).toBe(a);
    expect(arrival(second.message_id)!.landed_movement_id).toBe(b);
  });
});

describe("pending arrivals: whatever order the mails come in", () => {
  /** What a person sees of each request, by its mail: its state and the day it was paid. */
  const ends = (mails: BrokerNotification[]) =>
    mails.map((n) => {
      const a = arrival(n.message_id)!;
      const paid = a.landed_movement_id == null ? null : (db.prepare(`SELECT occurred_on AS d FROM movements WHERE id = ?`).get(a.landed_movement_id) as { d: string }).d;
      return [a.state, a.resolved_by, paid];
    });

  it("a payment read after its request was filed as history lands it", () => {
    const n = request({ at: "2026-03-02T10:00:00-03:00", amount: 80000, due: "2026-03-03" });
    applyFintualPendingArrivals([n], [], "2026-12-01");
    expect(arrival(n.message_id)!.state).toBe("expired");
    applyFintualPendingArrivals([n], [transfer(bank, 80000, "2026-03-03")], "2026-12-01");
    expect(ends([n])).toEqual([["landed", "movement", "2026-03-03"]]);
  });

  it("a request is not answered by a payment more than a week past its day", () => {
    const n = request({ at: "2025-03-02T10:00:00-03:00", amount: 80000, due: "2025-03-03" });
    applyFintualPendingArrivals([n], [transfer(bank, 80000, "2025-03-11")], "2026-12-01");
    expect(arrival(n.message_id)!.state).toBe("expired");
    applyFintualPendingArrivals([n], [transfer(bank, 80000, "2025-03-10")], "2026-12-01");
    expect(ends([n])).toEqual([["landed", "movement", "2025-03-10"]]);
  });

  it("requests and payments of the same money end alike in every order, one to one", () => {
    const mails = [
      request({ at: "2026-03-02T10:00:00-03:00", amount: 80000, due: "2026-03-04" }),
      request({ at: "2026-03-03T10:00:00-03:00", amount: 80000, due: "2026-03-05" }),
      request({ at: "2026-03-05T10:00:00-03:00", amount: 80000, due: "2026-03-09" }),
    ];
    const cancel = cancellation({ at: "2026-03-03T10:00:00-03:00", amount: 80000 });
    const days = ["2026-03-04", "2026-03-09"];
    const orders = [["r0", "r1", "r2", "c", "p0", "p1"], ["p1", "r0", "r1", "p0", "c", "r2"], ["r1", "p0", "p1", "r2", "r0", "c"], ["p0", "p1", "r2", "r1", "r0", "c"]];
    const seen = orders.map((order) => {
      const read: BrokerNotification[] = [];
      const paid: number[] = [];
      for (const step of order) {
        if (step === "c") read.push(cancel);
        else if (step.startsWith("r")) read.push(mails[Number(step[1])]!);
        else paid.push(transfer(bank, 80000, days[Number(step[1])]!));
        applyFintualPendingArrivals(read, paid, "2026-12-01");
      }
      const end = ends(mails);
      cleanup();
      return end;
    });
    for (const end of seen) expect(end).toEqual([["landed", "movement", "2026-03-04"], ["cancelled", "cancel_mail", null], ["landed", "movement", "2026-03-09"]]);
  });

  it("lands neither of two requests one payment may answer, names both, and lands the one left when a person closes the other", () => {
    const [a, b] = [
      request({ at: "2026-11-16T10:00:00-03:00", amount: 60000, due: "2026-11-17" }),
      request({ at: "2026-11-17T10:00:00-03:00", amount: 60000, due: "2026-11-18" }),
    ];
    const paid = transfer(bank, 60000, "2026-11-20");
    const report = applyFintualPendingArrivals([a, b], [paid], "2026-11-24");
    expect(ends([a, b])).toEqual([["pending", null, null], ["pending", null, null]]);
    expect(report.ambiguous_payments.map((x) => [x.id, x.paid_on])).toEqual([a, b].map((n) => [arrival(n.message_id)!.id, ["2026-11-20"]]));
    cancelPendingArrivalByHand(arrival(a.message_id)!.id, null);
    expect(applyFintualPendingArrivals([a, b], [paid], "2026-11-24").ambiguous_payments).toEqual([]);
    expect(arrival(b.message_id)!.landed_movement_id).toBe(paid);
  });

  it("gives no request a payment made before it was asked", () => {
    const mails = ["2026-11-16", "2026-11-18"].map((day) => request({ at: `${day}T10:00:00-03:00`, amount: 60000, due: "2026-11-20" }));
    applyFintualPendingArrivals(mails, [transfer(bank, 60000, "2026-11-17"), transfer(bank, 60000, "2026-11-19")], "2026-11-20");
    expect(ends(mails).map(([state]) => state)).toEqual(["pending", "pending"]);
  });

  it("names no request of long ago whose payment cannot be told", () => {
    const mails = ["2026-03-03", "2026-03-04"].map((due) => request({ at: "2026-03-02T10:00:00-03:00", amount: 60000, due }));
    const report = applyFintualPendingArrivals(mails, [transfer(bank, 60000, "2026-03-06")], "2026-12-01");
    expect(report.ambiguous_payments).toEqual([]);
    expect(ends(mails).map(([state]) => state)).toEqual(["expired", "expired"]);
  });

  it("a second run of the same mails changes no row", () => {
    const n = request({ at: "2026-03-02T10:00:00-03:00", amount: 80000, due: "2026-03-03" });
    const lost = request({ at: "2026-04-02T10:00:00-03:00", amount: 70000, due: "2026-04-03" });
    const paid = transfer(bank, 80000, "2026-03-03");
    applyFintualPendingArrivals([n, lost], [paid], "2026-12-01");
    const writes = () => (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = 'pending_arrivals'`).get() as { n: number }).n;
    const before = writes();
    expect(applyFintualPendingArrivals([n, lost], [paid], "2026-12-01").landed).toEqual([]);
    expect(writes()).toBe(before);
  });

  it("a recent request that loses its payment to a nearer one waits again and is told late", () => {
    const first = request({ at: "2026-11-16T10:00:00-03:00", amount: 60000, due: "2026-11-17" });
    const second = request({ at: "2026-11-17T10:00:00-03:00", amount: 60000, due: "2026-11-19" });
    const paid = transfer(bank, 60000, "2026-11-19");
    applyFintualPendingArrivals([first], [paid], "2026-11-24");
    expect(arrival(first.message_id)!.state).toBe("landed");
    applyFintualPendingArrivals([first, second], [paid], "2026-11-24");
    expect(ends([first, second])).toEqual([["pending", null, null], ["landed", "movement", "2026-11-19"]]);
    expect(notifyLatePendingArrivals("2026-11-24").late_notified.map((l) => l.id)).toContain(arrival(first.message_id)!.id);
  });
});

describe("pending arrivals: cancelled", () => {
  it("cancels the one arrival of that goal, amount and request minute, once", () => {
    const n = request({ at: "2097-06-02T11:20:00-04:00", amount: 321000, due: "2097-06-04" });
    applyFintualPendingArrivals([n], [], TODAY);
    const c = cancellation({ at: "2097-06-02T11:20:00-04:00", amount: 321000 });
    expect(applyFintualPendingArrivals([n, c], [], TODAY).cancelled).toEqual([{ id: arrival(n.message_id)!.id, message_id: c.message_id }]);
    expect(arrival(n.message_id)).toMatchObject({ state: "cancelled", resolved_by: "cancel_mail" });
    const again = applyFintualPendingArrivals([n, c], [], TODAY);
    expect(again.cancelled).toHaveLength(0);
    expect(again.unmatched_cancellations).toHaveLength(0);
  });

  it("cancels a request that arrives in the same batch after its cancellation", () => {
    const c = cancellation({ at: "2097-06-02T11:20:00-04:00", amount: 321000 });
    const n = request({ at: "2097-06-02T11:20:00-04:00", amount: 321000, due: "2097-06-04" });
    applyFintualPendingArrivals([c, n], [], TODAY);
    expect(arrival(n.message_id)!.state).toBe("cancelled");
  });

  it("reports a cancellation that names no request, or several, and changes nothing", () => {
    const n = request({ at: "2097-06-02T11:20:00-04:00", amount: 321000, due: "2097-06-04" });
    applyFintualPendingArrivals([n], [], TODAY);
    const otherMinute = cancellation({ at: "2097-06-02T11:21:00-04:00", amount: 321000 });
    const otherAmount = cancellation({ at: "2097-06-02T11:20:00-04:00", amount: 321001 });
    const report = applyFintualPendingArrivals([otherMinute, otherAmount], [], TODAY);
    expect(report.unmatched_cancellations.map((u) => u.message_id)).toEqual([otherMinute.message_id, otherAmount.message_id]);
    expect(arrival(n.message_id)!.state).toBe("pending");
    const twin = request({ at: "2097-06-02T11:20:00-04:00", amount: 321000, due: "2097-06-04" });
    applyFintualPendingArrivals([twin], [], TODAY);
    const both = cancellation({ at: "2097-06-02T11:20:00-04:00", amount: 321000 });
    expect(applyFintualPendingArrivals([both], [], TODAY).unmatched_cancellations[0]!.reason).toMatch(/2 requests/);
    expect([arrival(n.message_id)!.state, arrival(twin.message_id)!.state]).toEqual(["pending", "pending"]);
  });

  it("is cancelled by hand: 404 unknown, 409 once closed, and its late notification resolves", () => {
    const n = request({ at: "2026-11-18T12:00:00-03:00", amount: 70000, due: "2026-11-20" });
    applyFintualPendingArrivals([n], [], "2026-11-21");
    const id = arrival(n.message_id)!.id;
    notifyLatePendingArrivals("2026-11-24");
    expect(openLateNotifications(id)).toBe(1);
    expect(cancelPendingArrivalByHand(id, "will not come")).toEqual({ id, state: "cancelled" });
    expect(openLateNotifications(id)).toBe(0);
    expect(() => cancelPendingArrivalByHand(id, null)).toThrow(/already cancelled/);
    expect(() => cancelPendingArrivalByHand(2_000_000_000, null)).toThrow(/not found/);
  });
});

describe("pending arrivals: first import and late", () => {
  it("lands or expires historical requests on their first import, with no notification", () => {
    const paidOne = request({ at: "2026-03-02T10:00:00-03:00", amount: 80000, due: "2026-03-03" });
    const lostOne = request({ at: "2026-03-05T10:00:00-03:00", amount: 90000, due: "2026-03-06" });
    const recent = request({ at: "2026-11-25T10:00:00-03:00", amount: 95000, due: "2026-11-26" });
    const paid = transfer(bank, 80000, "2026-03-03");
    const report = applyFintualPendingArrivals([paidOne, lostOne, recent], [paid], "2026-12-01");
    expect(arrival(paidOne.message_id)).toMatchObject({ state: "landed", landed_movement_id: paid });
    expect(arrival(lostOne.message_id)).toMatchObject({ state: "expired", resolved_by: "first_import" });
    expect(arrival(recent.message_id)!.state).toBe("pending");
    expect(report.expired.map((e) => e.source_ref)).toEqual([lostOne.message_id]);
    expect(report.written.map((w) => w.state).sort()).toEqual(["expired", "landed", "pending"]);
    for (const n of [paidOne, lostOne]) expect(openLateNotifications(arrival(n.message_id)!.id)).toBe(0);
  });

  it("notifies once, two Chile bank days past the expected day, and resolves on landing", () => {
    expect(lateNotificationDay("2026-11-20")).toBe("2026-11-24");
    const n = request({ at: "2026-11-18T12:00:00-03:00", amount: 60000, due: "2026-11-20" });
    applyFintualPendingArrivals([n], [], "2026-11-21");
    const id = arrival(n.message_id)!.id;
    expect(notifyLatePendingArrivals("2026-11-23").late_notified).toHaveLength(0);
    expect(notifyLatePendingArrivals("2026-11-24").late_notified).toEqual([{ id, expected_on: "2026-11-20" }]);
    expect(openLateNotifications(id)).toBe(1);
    const message = db.prepare(`SELECT title FROM app_messages WHERE condition_key = ?`).get(pendingArrivalConditionKey(id)) as { title: string };
    expect(message.title).toBe(PENDING_ARRIVAL_LATE_TITLE);
    expect(notifyLatePendingArrivals("2026-11-25").late_notified).toHaveLength(0);
    const paid = transfer(bank, 60000, "2026-11-25");
    applyFintualPendingArrivals([n], [paid], "2026-11-25");
    expect(arrival(n.message_id)!.state).toBe("landed");
    expect(openLateNotifications(id)).toBe(0);
  });
});

describe("pending arrivals: dollar requests", () => {
  function storeRequest(messageId: string, due: string): void {
    db.prepare(
      `INSERT INTO broker_withdrawal_requests (message_id, broker, requested_at, subject, currency, gross_amount, net_amount, destination_account, due_on)
       VALUES (?, 'fintual', '2097-06-01T22:22:00.000Z', 'Retiro en dólares confirmado', 'usd', 1010, 1000, ?, ?)`
    ).run(messageId, USD_NUMBER, due);
  }

  it("writes the stored request's arrival and lands it on its wire booking", () => {
    const messageId = mid("usd");
    storeRequest(messageId, "2097-06-04");
    syncWithdrawalRequestArrivals(TODAY);
    expect(arrival(messageId)).toMatchObject({ state: "pending", to_account_id: usdBank, amount: 1000, expected_on: "2097-06-04" });
    expect(listPendingArrivals(TODAY).find((a) => a.source_ref === messageId)?.amount).toEqual({ value: 1000, currency: "usd" });
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 100000, 'usd', '2097-06-04', 'vitest-pa wire')`
    ).run(goal, usdBank);
    const wire = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    db.prepare(`INSERT INTO incoming_wire_bookings (request_message_id, value_date, transfer_movement_id) VALUES (?, '2097-06-04', ?)`).run(messageId, wire);
    const report = syncWithdrawalRequestArrivals(TODAY);
    expect(report.landed).toEqual([{ id: arrival(messageId)!.id, movement_id: wire }]);
    expect(arrival(messageId)).toMatchObject({ state: "landed", resolved_by: "wire_booking" });
  });

  it("writes nothing for a destination no account declares (the wire step reports it)", () => {
    const messageId = mid("usd");
    db.prepare(
      `INSERT INTO broker_withdrawal_requests (message_id, broker, requested_at, subject, currency, gross_amount, net_amount, destination_account, due_on)
       VALUES (?, 'fintual', '2097-06-01T22:22:00.000Z', 'Retiro en dólares confirmado', 'usd', 1010, 1000, '880077777777', '2097-06-04')`
    ).run(messageId);
    syncWithdrawalRequestArrivals(TODAY);
    expect(arrival(messageId)).toBeUndefined();
  });
});

describe("pending arrivals: through the broker.notifications apply", () => {
  const ledger = () => ({
    movements: db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(${minorAmountSql("amount_minor", "currency")}), 0) AS s FROM movements`).get(),
    flows: (db.prepare(`SELECT COUNT(*) AS n FROM flows`).get() as { n: number }).n,
    valuations: db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(value), 0) AS s FROM valuations`).get(),
    balances: db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE from_account_id = ? OR to_account_id = ?`).get(goal, goal),
  });

  it("writes the arrival and nothing else: no movement, flow or valuation", () => {
    const before = ledger();
    const n = request({ at: "2097-07-02T15:00:00-04:00", amount: 333000, due: "2097-07-04" });
    const details = applyBrokerNotifications({ broker: "fintual", notifications: [n] });
    expect(details.written).toBe(0);
    expect(details.planned).toHaveLength(0);
    expect(details.pending_arrivals!.written).toHaveLength(1);
    expect(ledger()).toEqual(before);
  });

  it("lands the arrival on the retiro the same apply writes", () => {
    const n = request({ at: "2097-07-02T15:00:00-04:00", amount: 120000, due: "2097-07-04", to: "broker_balance" });
    const paid = brokerNotification({
      kind: "withdrawal_paid",
      subject: `Pagamos tu retiro de ${GOAL}`,
      occurred_at: "2097-07-04T15:00:00Z",
      goal_name: GOAL,
      amount: 119500,
      currency: "clp",
      units: "80.5",
      paid_to: "broker_balance",
      message_id: mid("paid"),
    });
    const details = applyBrokerNotifications({ broker: "fintual", notifications: [n, paid] });
    expect(details.written).toBe(1);
    const movement = db.prepare(`SELECT id FROM movements WHERE from_account_id = ? AND to_account_id = ? AND ${minorAmountSql("amount_minor", "currency")} = 119500`).get(goal, balance) as { id: number };
    expect(arrival(n.message_id)).toMatchObject({ state: "landed", landed_movement_id: movement.id });
    expect(details.pending_arrivals!.landed).toEqual([{ id: arrival(n.message_id)!.id, movement_id: movement.id }]);
  });
});

describe("POST /api/pending-arrivals/:id/cancel", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerPendingArrivalRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (id: number | string, body: unknown) =>
    fetch(`${base}/api/pending-arrivals/${id}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("cancels a pending arrival, refuses a bad body, an unknown id and a closed one", async () => {
    const n = request({ at: "2097-06-02T15:00:00-04:00", amount: 44000, due: "2097-06-04" });
    applyFintualPendingArrivals([n], [], TODAY);
    const id = arrival(n.message_id)!.id;
    expect((await post(id, { note: 7 })).status).toBe(400);
    expect((await post("abc", {})).status).toBe(400);
    expect((await post(2_000_000_000, {})).status).toBe(404);
    const ok = await post(id, { note: "  will not come  " });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id, state: "cancelled" });
    expect(db.prepare(`SELECT resolution_note FROM pending_arrivals WHERE id = ?`).get(id)).toEqual({ resolution_note: "will not come" });
    expect((await post(id, {})).status).toBe(409);
  });
});
