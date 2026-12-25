import { describe, expect, it } from "vitest";
import { stepFailureClassOf } from "../stepFailure.js";
import { assertApiOk } from "./payload.js";

const answer = (status: string) => ({ METADATA: { STATUS: status, DESCRIPCION: "No es posible abrir la Url" } });
const failureOf = (body: unknown): unknown => {
  try {
    assertApiOk(body, "synthetic");
  } catch (err) {
    return err;
  }
  return null;
};

describe("assertApiOk", () => {
  it("calls a gateway that reached nothing temporary, and no other refusal", () => {
    const unreachable = failureOf(answer("600"));
    expect(stepFailureClassOf(unreachable)).toEqual({ class: "transient", kind: "timeout" });
    expect(String(unreachable)).toContain("temporary failure at the bank");
    expect(stepFailureClassOf(failureOf(answer("101")))).toBeNull();
  });
});
