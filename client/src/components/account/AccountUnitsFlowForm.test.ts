import { describe, expect, it } from "vitest";
import { buildUnitsFlowBody, type UnitsFlowDraft } from "./AccountUnitsFlowForm";

const DRAFT: UnitsFlowDraft = {
  id: "vitest", occurredOn: "2022-05-19", direction: "in", amountClp: "300000", unitsDelta: "6", counterUnits: "30", note: "", counterpartAccountId: 7,
};

describe("a flow between two pension accounts", () => {
  it("states the units that left and the ones that arrived, whichever account it is entered from", () => {
    expect(buildUnitsFlowBody(DRAFT, true)).toMatchObject({ units_delta: 30, counter_units_delta: 6, counterpart_role: "from" });
    expect(buildUnitsFlowBody({ ...DRAFT, direction: "out" }, true)).toMatchObject({ units_delta: 6, counter_units_delta: 30, counterpart_role: "to" });
    expect(buildUnitsFlowBody({ ...DRAFT, counterUnits: "" }, true)).toBeNull();
  });

  it("states one count with a cash account", () => {
    expect(buildUnitsFlowBody(DRAFT, false)).not.toHaveProperty("counter_units_delta");
  });
});
