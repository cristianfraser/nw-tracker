import { expect, it } from "vitest";
import { buildPostBody, type BookMovementDraft } from "./AccountBookMovementsForm";

const DRAFT: BookMovementDraft = {
  id: "vitest", occurredOn: "2031-05-31", direction: "in", amountClp: "1000", note: "", counterpartAccountId: "", rowKind: "",
};

it("a savings row's kind says its sign and its stored fields; a transfer states none", () => {
  expect(buildPostBody({ ...DRAFT, rowKind: "withdrawal" })).toMatchObject({ amount: -1000, flow_kind: "withdrawal", interest_part: null });
  expect(buildPostBody({ ...DRAFT, direction: "out", rowKind: "interest" })).toMatchObject({ amount: 1000, flow_kind: "savings_earnings", interest_part: "interest" });
  expect(buildPostBody({ ...DRAFT, rowKind: "deposit", counterpartAccountId: 7 })).not.toHaveProperty("flow_kind");
  expect(buildPostBody({ ...DRAFT, direction: "out" })).toEqual({ amount: -1000, currency: "clp", occurred_on: "2031-05-31" });
});
