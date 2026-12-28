/** Which transfer each line of a bank document lists (`transferLegAssignment.ts`), over synthetic lines. */
import { describe, expect, it } from "vitest";
import { assignTransferLegs, type AssignableBankLine, type OpenMailTransfer } from "./transferLegAssignment.js";

const line = (key: number, day: string, more: Partial<AssignableBankLine> = {}): AssignableBankLine => ({
  key,
  description: "",
  document_no: "",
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
  message_id: `<${id}@test>`,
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
    expect([...r.listed_mail_transfers].map(([id, l]) => [id, l.stored_day])).toEqual([[9, "2097-04-01"]]);
  });

  it("judges a mail's transfer that has its line again only when a new line fits it", () => {
    const has = (id: number, day: string) => ({ ...retiro(id, "2097-03-31"), line: { bank_day: day, line_day: day, printed: null } });
    const leg = (id: number, day: string) => ({ id, posted_on: null, occurred_on: day, signed_coins: 500, stated_day: false, broker: null });
    const again = assignTransferLegs([line(1, "2097-03-31")], [leg(9, "2097-03-31")], [], [has(9, "2097-03-31")]);
    expect([[...again.leg_of], again.withdrawn]).toEqual([[[1, 9]], []]);
    // The other line prints another broker, or is a bank charge: neither can be its money.
    for (const more of [{ printed: "racional" as const }, { no_mail_transfer: true }, { signed_coins: 501 }]) {
      expect(assignTransferLegs([line(2, "2097-04-01", more)], [leg(9, "2097-03-31")], [], [has(9, "2097-03-31")]).withdrawn).toEqual([]);
    }
    // Beside the line it had: that one is written again as the money it was.
    const both = assignTransferLegs([line(1, "2097-03-31"), line(2, "2097-04-01")], [leg(9, "2097-03-31")], [], [has(9, "2097-03-31")]);
    expect([both.withdrawn, [...both.written_again]]).toEqual([[9], [[9, 1]]]);
    // Listed by itself, the new line is never taken for the transfer's own; the line it had is not in the document and gets its row back.
    const other = assignTransferLegs([line(2, "2097-04-01", { window_start: "2097-03-31" })], [leg(9, "2097-03-31")], [], [has(9, "2097-03-31")]);
    expect([other.leg_of.size, other.withdrawn, other.restored]).toEqual([0, [9], [9]]);
  });

  it("gives a mail's second transfer its own line and leaves the first with its own", () => {
    const first = { ...retiro(8, "2097-03-31"), line: { bank_day: "2097-03-31", line_day: "2097-03-31", printed: null } };
    const r = assignTransferLegs([line(0, "2097-04-01")], [], [retiro(9, "2097-04-01")], [first]);
    expect([[...r.leg_of], r.withdrawn]).toEqual([[[0, 9]], []]);
  });

  it("goes by the bank's day of a line, not by the day a listing read before it stores", () => {
    const read = (stored_day: string) =>
      [...assignTransferLegs([line(1, "2097-04-04", { stored_day }), line(2, "2097-04-02")], [], [retiro(8, "2097-04-01", 7), retiro(9, "2097-04-04", 6)]).leg_of].sort();
    expect(read("2097-04-01")).toEqual([[1, 9], [2, 8]]);
    expect(read("2097-04-01")).toEqual(read("2097-04-04"));
  });

  it("offers no bank charge and no line that has its own row to a mail's transfer", () => {
    expect(assignTransferLegs([line(1, "2097-03-31", { no_mail_transfer: true })], [], [retiro(9, "2097-03-31")]).leg_of.size).toBe(0);
  });
});
