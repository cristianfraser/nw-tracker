/**
 * A broker's deposit mail against the plain lines checking lists (`brokerDepositCheckingLines.ts`),
 * through the Racional notifications apply. Every case runs in a transaction that is rolled back,
 * on days of 2098 that no fixture uses.
 */
import { describe, expect, it } from "vitest";
import type { BrokerNotificationsApplyDetails } from "nw-tracker-contracts";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { racionalCashAccountId } from "./brokerAdapter.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

const AMOUNT = 1_234_567;

function deposit(day: string, id: string) {
  return brokerNotification({
    kind: "deposit",
    subject: "Tu depósito de CLP $1.234.567 está listo para invertir",
    occurred_at: `${day}T16:00:00.000Z`,
    message_id: `<vitest-deposit-line-${id}@test>`,
    amount: AMOUNT,
    currency: "clp",
  });
}

function checkingLine(day: string, amount = -AMOUNT): number {
  return Number(
    db
      .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, 'vitest deposit line')`)
      .run(checkingAccountId(), amount, day).lastInsertRowid
  );
}

const send = (...mails: ReturnType<typeof deposit>[]): BrokerNotificationsApplyDetails => applyBrokerNotifications({ broker: "racional", notifications: mails });

const movement = (id: number) =>
  db.prepare(`SELECT account_id, from_account_id, to_account_id, amount_minor, occurred_on, note FROM movements WHERE id = ?`).get(id) as {
    account_id: number | null;
    from_account_id: number | null;
    to_account_id: number | null;
    amount_minor: number;
    occurred_on: string;
    note: string | null;
  };

const transfersToRacional = () =>
  (db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE from_account_id = ? AND to_account_id = ? AND occurred_on LIKE '2098-%'`).get(checkingAccountId(), racionalCashAccountId("clp")) as { n: number }).n;

describe("a deposit mail and the checking line that already books it", () => {
  it("makes the line the transfer, in place, and the mail sent again is its duplicate", () => {
    rolledBack(() => {
      const mail = deposit("2098-03-12", "same-day");
      const line = checkingLine("2098-03-12");
      const first = send(mail);
      expect(first.planned.map((r) => [r.state, r.detail])).toEqual([["promoted", `checking line ${line} becomes the transfer`]]);
      expect(first.written).toBe(1);
      expect(movement(line)).toMatchObject({
        account_id: null,
        from_account_id: checkingAccountId(),
        to_account_id: racionalCashAccountId("clp"),
        // Checking lists the debit negative; a transfer's amount is positive.
        amount_minor: AMOUNT,
        occurred_on: "2098-03-12",
        note: "vitest deposit line",
      });
      expect(db.prepare(`SELECT broker, movement_id FROM broker_deposit_mail_claims WHERE message_id = ?`).get(mail.message_id)).toEqual({ broker: "racional", movement_id: line });
      const again = send(mail);
      expect(again.planned.map((r) => r.state)).toEqual(["duplicate"]);
      expect(again.written).toBe(0);
      expect(transfersToRacional()).toBe(1);
    });
  });

  it("takes a line up to the mirror window before the mail, keeping the line's day, and none older", () => {
    rolledBack(() => {
      const line = checkingLine("2098-03-07");
      expect(send(deposit("2098-03-12", "lead")).planned.map((r) => r.state)).toEqual(["promoted"]);
      expect(movement(line).occurred_on).toBe("2098-03-07");
    });
    rolledBack(() => {
      const line = checkingLine("2098-03-06");
      // Six days before: not this deposit's line, so the transfer is written from the mail, as with no line.
      expect(send(deposit("2098-03-12", "too-old")).planned.map((r) => r.state)).toEqual(["new"]);
      expect(movement(line).account_id).toBe(checkingAccountId());
    });
  });

  it("takes a line the bank dated the day after the mail, and dates the transfer on the mail's day with the bank's day kept", () => {
    rolledBack(() => {
      const line = checkingLine("2098-03-13");
      expect(send(deposit("2098-03-12", "posted-later")).planned.map((r) => r.state)).toEqual(["promoted"]);
      expect(movement(line)).toMatchObject({ from_account_id: checkingAccountId(), occurred_on: "2098-03-12" });
      expect(bankPostedOn(line, checkingAccountId())).toBe("2098-03-13");
    });
  });

  it("never takes a line of another amount", () => {
    rolledBack(() => {
      const line = checkingLine("2098-03-12", -AMOUNT - 1);
      expect(send(deposit("2098-03-12", "amount")).planned.map((r) => r.state)).toEqual(["new"]);
      expect(movement(line).account_id).toBe(checkingAccountId());
    });
  });

  it("pairs two mails and two lines one to one, the nearest day first", () => {
    rolledBack(() => {
      const early = checkingLine("2098-03-10");
      const late = checkingLine("2098-03-12");
      const details = send(deposit("2098-03-12", "b"), deposit("2098-03-10", "a"));
      expect(details.planned.map((r) => [r.occurred_on, r.state])).toEqual([
        ["2098-03-10", "promoted"],
        ["2098-03-12", "promoted"],
      ]);
      expect(movement(early).from_account_id).toBe(checkingAccountId());
      expect(movement(late).from_account_id).toBe(checkingAccountId());
      expect(transfersToRacional()).toBe(2);
    });
  });

  it("leaves a mail two lines may be for a person: nothing is chosen and nothing written", () => {
    rolledBack(() => {
      const one = checkingLine("2098-03-11");
      const two = checkingLine("2098-03-12");
      const details = send(deposit("2098-03-12", "ambiguous"));
      expect(details.planned.map((r) => [r.state, r.code])).toEqual([["manual", "checking_line_ambiguous"]]);
      expect(details.planned[0]?.detail).toContain(`movements ${one}, ${two}`);
      expect(details.written).toBe(0);
      expect(transfersToRacional()).toBe(0);
      expect(movement(one).account_id).toBe(checkingAccountId());
    });
  });

  it("leaves two mails that one line may be for a person", () => {
    rolledBack(() => {
      checkingLine("2098-03-12");
      const details = send(deposit("2098-03-12", "twin-a"), deposit("2098-03-12", "twin-b"));
      // One mail takes the line; the other has a line that fits and is not its own.
      expect(details.planned.map((r) => r.state).sort()).toEqual(["manual", "promoted"]);
      expect(details.planned.find((r) => r.state === "manual")?.code).toBe("checking_line_ambiguous");
      expect(transfersToRacional()).toBe(1);
    });
  });

  it("waits, typed, while no checking account is on file", () => {
    rolledBack(() => {
      // Filed under the brokerage, no account is a checking account any more.
      const elsewhere = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%brokerage%' ORDER BY id LIMIT 1`).get() as { id: number };
      db.prepare(`UPDATE accounts SET asset_group_id = ? WHERE id IN (${listMovementBalanceCashAccountIds().join(",")})`).run(elsewhere.id);
      const details = send(deposit("2098-03-12", "no-checking"));
      expect(details.planned.map((r) => [r.state, r.code])).toEqual([["manual", "undeclared_account"]]);
      expect(details.written).toBe(0);
    });
  });
});
