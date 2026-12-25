/** Which transfer each line of a bank document lists (`transferLegAssignment.ts`), over synthetic lines. */
import { describe, expect, it } from "vitest";
import { assignTransferLegs, type AssignableBankLine, type OpenMailTransfer } from "./transferLegAssignment.js";

const line = (key: number, day: string, more: Partial<AssignableBankLine> = {}): AssignableBankLine => ({
  key,
  bank_day: day,
  stored_day: day,
  signed_coins: 500,
  printed: null,
  window_start: day,
  stated_day_window_start: day,
  ...more,
});
const retiro = (id: number, day: string, goal = 7): OpenMailTransfer => ({
  id,
  broker: "fintual",
  mail_day: day,
  first_day: day,
  last_day: "2097-04-30",
  signed_coins: 500,
  other_account_id: goal,
});

describe("assignTransferLegs", () => {
  it("counts a line of another document of the import, and leaves a transfer that is that line's to that document", () => {
    const next = line(2, "2097-04-01", { elsewhere: true });
    expect(assignTransferLegs([line(1, "2097-03-31"), next], [], [retiro(9, "2097-03-31")]).withdrawn).toEqual([9]);
    const alone = assignTransferLegs([next], [], [retiro(9, "2097-03-31")]);
    expect([alone.leg_of.size, alone.listed_mail_transfers.size, alone.withdrawn]).toEqual([0, 0, []]);
  });

  it("never says which of two goals one credit came from", () => {
    const two = assignTransferLegs([line(1, "2097-03-31")], [], [retiro(8, "2097-03-31", 7), retiro(9, "2097-03-31", 6)]);
    expect([two.leg_of.size, two.withdrawn]).toEqual([0, [8, 9]]);
  });

  it("gives a line back the transfer the bank already filed on its day, before the mail's transfers look", () => {
    const filed = { id: 5, posted_on: "2097-03-31", occurred_on: "2097-03-28", signed_coins: 500, stated_day: false, broker: null };
    const r = assignTransferLegs([line(1, "2097-03-31"), line(2, "2097-04-01")], [filed], [retiro(9, "2097-03-31")]);
    expect([...r.leg_of]).toEqual([[1, 5], [2, 9]]);
    expect([...r.listed_mail_transfers]).toEqual([[9, "2097-04-01"]]);
  });

  it("offers no bank charge and no line that has its own row to a mail's transfer", () => {
    expect(assignTransferLegs([line(1, "2097-03-31", { no_mail_transfer: true })], [], [retiro(9, "2097-03-31")]).leg_of.size).toBe(0);
  });
});
