import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { PENDING_LIMIT_DAYS } from "./pendingLimit.js";
import { settleWaiting } from "./waitingSince.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-waiting-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it("waits from the first run that found it, fails past the limit, and forgets what arrived", () => {
  const file = path.join(dir, "waiting.json");
  const start = new Date("2030-01-01T12:00:00Z");
  const day = (n: number) => new Date(start.getTime() + n * 86_400_000);
  expect(settleWaiting(file, new Map(), start)).toEqual([]);
  expect(fs.existsSync(file)).toBe(false);
  expect(settleWaiting(file, new Map([["a", "no wallet"]]), start)).toEqual([]);
  // Another reason, and another one beside it, do not start the wait again.
  expect(settleWaiting(file, new Map([["a", "no row"], ["b", "no row"]]), day(PENDING_LIMIT_DAYS))).toEqual([]);
  expect(settleWaiting(file, new Map([["a", "no row"], ["b", "no row"]]), day(PENDING_LIMIT_DAYS + 1))).toEqual([
    `a — no row; waiting since 2030-01-01, over ${PENDING_LIMIT_DAYS} days`,
  ]);
  expect(settleWaiting(file, new Map([["b", "no row"]]), day(PENDING_LIMIT_DAYS + 2))).toEqual([]);
  expect(settleWaiting(file, new Map([["a", "no row"]]), day(PENDING_LIMIT_DAYS + 3))).toEqual([]);
});
