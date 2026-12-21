import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAppMessagesByHand } from "./appMessages.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import {
  RUNTIME_ERROR_OPEN_CAP,
  RUNTIME_ERROR_OVERFLOW_KEY,
  RUNTIME_ERROR_QUIET_DAYS,
  errorSignature,
  flushPendingRuntimeErrors,
  latestStoredErrorAtSite,
  normalizeErrorMessage,
  recordRuntimeError,
  resetRuntimeErrorMemory,
  runtimeErrorConditionKey,
  sweepRuntimeErrors,
} from "./runtimeErrors.js";
import { isClientError, routeErrorSite } from "./terminalErrorHandler.js";
import { schedulerRunFamily } from "./conditionTriage/families/schedulerRun.js";

const T0 = new Date("2037-03-01T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const DAY = 86_400_000;

function sqliteError(code: string, message: string): Error {
  class SqliteError extends Error {
    code = code;
  }
  return new SqliteError(message);
}

function openNotifications(key: string): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE kind = 'notification' AND condition_key = ? AND resolved_at IS NULL`)
      .get(key) as { n: number }
  ).n;
}

function allNotifications(key: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ?`).get(key) as { n: number }).n;
}

function row(hash: string) {
  return db.prepare(`SELECT count, last_seen, notified_at FROM runtime_error_signatures WHERE hash = ?`).get(hash) as
    | { count: number; last_seen: string; notified_at: string | null }
    | undefined;
}

function cleanUp() {
  resetRuntimeErrorMemory();
  db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'error:%'`).run();
  db.prepare(`DELETE FROM runtime_error_signatures`).run();
}

describe("error signatures", () => {
  it("one route with different ids, days and quoted names is one signature", () => {
    const a = errorSignature("GET /api/accounts/:id", new Error(`account 812 has no holding on 2037-01-04 for "Cuenta A"`));
    const b = errorSignature("GET /api/accounts/:id", new Error(`account 9 has no holding on 2037-02-11 for "Otra"`));
    expect(a.hash).toBe(b.hash);
    expect(a.message_norm).toBe("account # has no holding on <date> for «…»");
    expect(a.hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("another site, class or SQLite code is another signature", () => {
    const busy = errorSignature("POST /api/movements", sqliteError("SQLITE_BUSY", "database is locked"));
    const constraint = errorSignature("POST /api/movements", sqliteError("SQLITE_CONSTRAINT_CHECK", "database is locked"));
    const elsewhere = errorSignature("POST /api/other", sqliteError("SQLITE_BUSY", "database is locked"));
    expect(busy.error_class).toBe("SqliteError[SQLITE_BUSY]");
    expect(new Set([busy.hash, constraint.hash, elsewhere.hash]).size).toBe(3);
  });

  it("normalises uuids and hex runs but keeps plain words", () => {
    expect(normalizeErrorMessage("job 3f2a9c1e-0b4d-4c2e-9f00-1a2b3c4d5e6f lost, sha deadbeef42 differs")).toBe("job <uuid> lost, sha <hex> differs");
    expect(normalizeErrorMessage("  facade   failed ")).toBe("facade failed");
  });

  it("a rejection that is no Error has a class of its own", () => {
    expect(errorSignature("process:unhandledRejection", "boom").error_class).toBe("NonError(string)");
  });

  it("route sites are the method and the route pattern; a request no route matched says so", () => {
    expect(routeErrorSite({ method: "GET", baseUrl: "", route: { path: "/api/accounts/:id" } })).toBe("GET /api/accounts/:id");
    expect(routeErrorSite({ method: "POST", baseUrl: "", route: undefined })).toBe("POST (no route)");
  });

  it("client errors are not server errors", () => {
    expect(isClientError(new InputError("bad field"))).toBe(true);
    expect(isClientError(Object.assign(new Error("request entity too large"), { status: 413 }))).toBe(true);
    expect(isClientError(new Error("boom"))).toBe(false);
    expect(isClientError(Object.assign(new Error("upstream"), { status: 502 }))).toBe(false);
  });
});

describe("recording and the end rule", () => {
  beforeEach(cleanUp);
  afterAll(cleanUp);

  it("notifies once while open; occurrences within a minute are counted and written later", () => {
    const err = new Error("cannot read the mark of 12");
    const { hash } = errorSignature("GET /api/x", err);
    const key = runtimeErrorConditionKey(hash);
    recordRuntimeError("GET /api/x", err, { now: T0 });
    recordRuntimeError("GET /api/x", new Error("cannot read the mark of 13"), { now: at(10_000) });
    expect(openNotifications(key)).toBe(1);
    expect(row(hash)?.count).toBe(1);
    recordRuntimeError("GET /api/x", err, { now: at(70_000) });
    expect(row(hash)?.count).toBe(3);
    expect(allNotifications(key)).toBe(1);
  });

  it("the sweeper resolves a signature quiet for the period, and not before", () => {
    const err = new Error("boom");
    const { hash } = errorSignature("GET /api/y", err);
    const key = runtimeErrorConditionKey(hash);
    recordRuntimeError("GET /api/y", err, { now: T0 });
    expect(sweepRuntimeErrors(at((RUNTIME_ERROR_QUIET_DAYS - 1) * DAY)).resolved).toEqual([]);
    expect(openNotifications(key)).toBe(1);
    expect(sweepRuntimeErrors(at(RUNTIME_ERROR_QUIET_DAYS * DAY + 1000)).resolved).toEqual([key]);
    expect(openNotifications(key)).toBe(0);
  });

  it("a counted occurrence written by the sweeper keeps the signature open", () => {
    const err = new Error("boom");
    const { hash } = errorSignature("GET /api/z", err);
    recordRuntimeError("GET /api/z", err, { now: T0 });
    recordRuntimeError("GET /api/z", err, { now: at(30_000) });
    // Not written yet: the sweeper writes it first, so its last_seen is the second occurrence.
    sweepRuntimeErrors(at(RUNTIME_ERROR_QUIET_DAYS * DAY + 10_000));
    expect(row(hash)?.count).toBe(2);
    expect(openNotifications(runtimeErrorConditionKey(hash))).toBe(1);
  });

  it("a signature resolved by hand notifies again on its next occurrence", () => {
    const err = new Error("again");
    const { hash } = errorSignature("GET /api/h", err);
    const key = runtimeErrorConditionKey(hash);
    recordRuntimeError("GET /api/h", err, { now: T0 });
    expect(resolveAppMessagesByHand(key)).toBe(1);
    recordRuntimeError("GET /api/h", err, { now: at(2 * 60_000) });
    expect(openNotifications(key)).toBe(1);
    expect(allNotifications(key)).toBe(2);
  });

  it("past the cap a new signature is only counted, and error:overflow is raised once", () => {
    for (let i = 0; i < RUNTIME_ERROR_OPEN_CAP; i++) recordRuntimeError(`GET /api/cap${i}`, new Error("boom"), { now: T0 });
    const extra = errorSignature("GET /api/extra", new Error("boom"));
    recordRuntimeError("GET /api/extra", new Error("boom"), { now: T0 });
    recordRuntimeError("GET /api/extra2", new Error("boom"), { now: T0 });
    expect(openNotifications(runtimeErrorConditionKey(extra.hash))).toBe(0);
    expect(row(extra.hash)?.notified_at).toBeNull();
    expect(allNotifications(RUNTIME_ERROR_OVERFLOW_KEY)).toBe(1);
    // The overflow closes once no held-back signature was seen in the quiet period.
    expect(sweepRuntimeErrors(at(RUNTIME_ERROR_QUIET_DAYS * DAY + 1000)).resolved).toContain(RUNTIME_ERROR_OVERFLOW_KEY);
  });

  it("never throws when the database refuses the write, and writes it once the database is back", () => {
    const err = new Error("locked out");
    const { hash } = errorSignature("GET /api/busy", err);
    const spy = vi.spyOn(db, "transaction").mockImplementation(() => {
      throw sqliteError("SQLITE_BUSY", "database is locked");
    });
    expect(() => recordRuntimeError("GET /api/busy", err, { now: T0 })).not.toThrow();
    expect(row(hash)).toBeUndefined();
    spy.mockRestore();
    expect(flushPendingRuntimeErrors(at(1000))).toBe(0);
    expect(row(hash)?.count).toBe(1);
    expect(openNotifications(runtimeErrorConditionKey(hash))).toBe(1);
  });

  it("deletes rows long gone that are not open", () => {
    const err = new Error("old");
    const { hash } = errorSignature("GET /api/old", err);
    recordRuntimeError("GET /api/old", err, { now: T0 });
    sweepRuntimeErrors(at(RUNTIME_ERROR_QUIET_DAYS * DAY + 1000));
    expect(sweepRuntimeErrors(at(181 * DAY)).deleted).toBe(1);
    expect(row(hash)).toBeUndefined();
  });

  it("an error stored for another condition raises nothing, counts for no overflow, and is what its family reads", () => {
    const key = "scheduler-run:vitest-job";
    const err = new Error("run broke on day 2037-01-02");
    recordRuntimeError(key, err, { now: T0, raise: false });
    const { hash } = errorSignature(key, err);
    expect(openNotifications(runtimeErrorConditionKey(hash))).toBe(0);
    expect(latestStoredErrorAtSite(key)?.hash).toBe(hash);
    expect(latestStoredErrorAtSite("scheduler-run:vitest-other")).toBeNull();
    const slice = schedulerRunFamily.cutSlice(key, 30, T0);
    expect(slice.error?.ref).toBe(`runtime_error_signatures:${hash}`);
  });
});
