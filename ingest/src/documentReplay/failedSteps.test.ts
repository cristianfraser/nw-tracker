import { expect, it } from "vitest";
import { failedStepProblems, failedSteps, type FailedSteps } from "./failedSteps.js";

const none: FailedSteps = new Map();
const step = (label: string, ok: boolean, more: object = {}) => ({ label, ok, ...more });

it("calls a step still failing in the last poll a problem, by its name and failure code", () => {
  const first = failedSteps(none, [step("Pension read", false), step("Bills", false, { failure_class: { class: "transient", kind: "timeout" } }), step("Cards", true)]);
  const last = failedSteps(first, [step("Pension read", false), step("Bills", false, { failure_class: { class: "transient", kind: "timeout" } }), step("Feed", false, { timed_out: true })]);
  expect(failedStepProblems(last)).toEqual([
    "Pension read still failed in the last poll (unclassified, 2 poll(s) in a row)",
    "Bills still failed in the last poll (transient:timeout, 2 poll(s) in a row)",
    "Feed still failed in the last poll (timed_out, 1 poll(s) in a row)",
  ]);
});

it("does not call a step a problem that failed and then succeeded", () => {
  expect(failedStepProblems(failedSteps(failedSteps(none, [step("Bills", false)]), [step("Bills", true)]))).toEqual([]);
});

it("keeps a failure that no later poll tried again", () => {
  const failed = failedSteps(none, [step("Payslips", false, { failure_class: { class: "transient", kind: "timeout" } })]);
  const later = failedSteps(failedSteps(failed, [step("Cards", true)]), [step("Cards", true)]);
  expect(failedStepProblems(later)).toEqual(["Payslips failed, and no later poll ran it again (transient:timeout, 1 poll(s) in a row)"]);
  expect(failedStepProblems(failedSteps(later, [step("Payslips", true)]))).toEqual([]);
});

it("takes the last run of a step a poll runs twice", () => {
  expect(failedStepProblems(failedSteps(none, [step("Inbox", false), step("Inbox", true)]))).toEqual([]);
});
