import { expect, it } from "vitest";
import { unprovenGoalProblems } from "./unprovenGoals.js";

it("is a problem while a goal of the certificate is unproven, and only then", () => {
  expect(unprovenGoalProblems({ "fintual-certificado": 2, "broker-lines": 1 })).toEqual(["Fintual's certificate: 2 goal(s) it could not prove or rows it could not place"]);
  expect(unprovenGoalProblems({ "broker-lines": 1, "fintual-certificado-missing": 1 })).toEqual([]);
  expect(() => unprovenGoalProblems(undefined)).toThrow();
});
