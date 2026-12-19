/**
 * The DJ 1929 broker condition (`brokerCheck.ts`): the import raises `dj1929-broker:<broker>:<year>`
 * once while a file differs, an agreeing verdict resolves it, a year not compared leaves it, and the
 * nightly section holds the keys it did not judge. Synthetic fixtures only: the Vitest person's AT2026
 * builds with no foreign rows, so any file stored for it differs.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { BrokerDj1929FilePayload } from "nw-tracker-contracts";
import { db } from "../db.js";
import { insertAppMessage } from "../appMessages.js";
import { applyBrokerDj1929File } from "../brokerDj1929FileApply.js";
import { checkDj1929Brokers } from "../ledgerIntegrity.js";
import { dj1929BrokerConditionKey, dj1929YearsToJudge, settleDj1929Verdict, type Dj1929BrokerVerdict } from "./brokerCheck.js";

const YEAR = 2026;
const BROKER = "racional";
const KEY = dj1929BrokerConditionKey(BROKER, YEAR);
const VITEST_PREFIX = "dj1929-broker:vitest";

const openCount = (key: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as { n: number }).n;
const cleanup = () => {
  db.prepare(`DELETE FROM broker_dj1929_files WHERE broker = ? AND tax_year = ?`).run(BROKER, YEAR);
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ? OR condition_key LIKE ?`).run(KEY, `${VITEST_PREFIX}%`);
};
beforeEach(cleanup);
afterAll(cleanup);

const payload = (sha: string): BrokerDj1929FilePayload => ({
  broker: BROKER,
  tax_year: YEAR,
  file: { name: "vitest-dj1929.csv", sha256: sha.repeat(64) },
  rows: [{ operation: 13, name: "ZZ VITEST FUND", taxId: "9ZZ000077", country: "US", valueDec31Clp: 5000, gainsClp: 0, lossesClp: 0 }],
});

const verdict = (key: string, status: Dj1929BrokerVerdict["status"]): Dj1929BrokerVerdict => ({
  key,
  broker: "vitest",
  taxYear: 2099,
  status,
  title: "DJ 1929 differs from vitest's file",
  body: "vitest",
});

describe("the import settles the broker condition", () => {
  it("a file the app's rows do not match raises the key once, however often it is resent", () => {
    expect(applyBrokerDj1929File(payload("a")).comparison).toBe("differs");
    expect(openCount(KEY)).toBe(1);
    expect(applyBrokerDj1929File(payload("b")).comparison).toBe("differs");
    expect(openCount(KEY)).toBe(1);
  });
});

describe("settleDj1929Verdict", () => {
  it("raises on differs, resolves on agrees, leaves the key on not_compared", () => {
    const key = `${VITEST_PREFIX}:2099`;
    settleDj1929Verdict(verdict(key, "differs"));
    expect(openCount(key)).toBe(1);
    settleDj1929Verdict(verdict(key, "not_compared"));
    expect(openCount(key)).toBe(1);
    settleDj1929Verdict(verdict(key, "agrees"));
    expect(openCount(key)).toBe(0);
  });
});

describe("the nightly section", () => {
  it("finds what differs, and holds every open key it did not judge as agreeing", () => {
    const differs = `${VITEST_PREFIX}-a:2099`;
    const agrees = `${VITEST_PREFIX}-b:2099`;
    const notCompared = `${VITEST_PREFIX}-c:2099`;
    const unjudged = `${VITEST_PREFIX}-d:2098`;
    for (const key of [agrees, notCompared, unjudged]) insertAppMessage("notification", "vitest", "vitest", { conditionKey: key });
    const section = checkDj1929Brokers("2026-12-19", [verdict(differs, "differs"), verdict(agrees, "agrees"), verdict(notCompared, "not_compared")]);
    expect(section.findings.map((f) => f.key)).toEqual([differs]);
    expect(section.checked).toBe(2);
    expect(section.held?.filter((k) => k.startsWith(VITEST_PREFIX)).sort()).toEqual([notCompared, unjudged].sort());
  });

  it("judges a year with an open key even when its F22 is filed", () => {
    insertAppMessage("notification", "vitest", "vitest", { conditionKey: `${VITEST_PREFIX}:2097` });
    expect(dj1929YearsToJudge()).toContain(2097);
  });
});
