import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { brokersWithMailsWaiting, listedTradesComing, listedTradesWanted, recordListedTradesWanted, recordMailsWaiting, rowsWaiting } from "./mailsWaiting.js";

const row = (over: Partial<BrokerNotificationPlanRow>): BrokerNotificationPlanRow =>
  ({ occurred_on: "2098-03-02", kind: "buy", amount: 10, currency: "usd", legs: null, state: "manual", ...over }) as BrokerNotificationPlanRow;

afterEach(() => vi.unstubAllEnvs());

describe("broker mails that wait", () => {
  it("counts what the installation lacks and a name the person answers in the app, never another row only a person settles", () => {
    expect(
      rowsWaiting([
        row({ code: "fund_name_unanswered" }),
        row({ code: "fund_name_contradicted" }),
        row({ code: "undeclared_account" }),
        row({ code: "position_history_missing" }),
        row({ code: "checking_line_ambiguous" }),
        row({ detail: "names no destination account" }),
        row({ state: "duplicate" }),
      ])
    ).toBe(4);
  });

  it("remembers them per broker until an import leaves none", () => {
    vi.stubEnv("CFRASER_CSV_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "nw-waiting-")));
    expect([...brokersWithMailsWaiting()]).toEqual([]);
    recordMailsWaiting("fintual", 2);
    recordMailsWaiting("racional", 1);
    expect([...brokersWithMailsWaiting()]).toEqual(["fintual", "racional"]);
    recordMailsWaiting("fintual", 0);
    expect([...brokersWithMailsWaiting()]).toEqual(["racional"]);
  });

  it("remembers that Fintual's list is wanted until an import wants it no more", () => {
    vi.stubEnv("CFRASER_CSV_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "nw-waiting-")));
    recordListedTradesWanted(false);
    expect(listedTradesWanted()).toBe(false);
    recordListedTradesWanted(true);
    expect(listedTradesWanted()).toBe(true);
    recordListedTradesWanted(false);
    expect(listedTradesWanted()).toBe(false);
  });

  it("expects Fintual's list only where Fintual just answered, and not for long", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-waiting-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
    const now = Date.now();
    const hour = 60 * 60_000;
    // Nobody signed in here.
    expect(listedTradesComing(now)).toBe(false);
    fs.mkdirSync(path.join(dir, "fintual-readings"));
    // The goals can be answered to an old API token, with nobody signed in.
    fs.writeFileSync(path.join(dir, "fintual-readings", `goals-${new Date(now).toISOString().replace(/[:.]/g, "-")}.jsonl`), "");
    expect(listedTradesComing(now + 60_000)).toBe(false);
    fs.writeFileSync(path.join(dir, "fintual-readings", `positions-${new Date(now).toISOString().replace(/[:.]/g, "-")}.jsonl`), "");
    expect(listedTradesComing(now + 60_000)).toBe(true);
    expect(listedTradesComing(now + 3 * hour)).toBe(false);
    // Wanted for hours with Fintual answering: its list does not come.
    recordListedTradesWanted(true);
    expect(listedTradesComing(now + 60_000)).toBe(true);
    const old = new Date(now - 3 * hour);
    fs.utimesSync(path.join(dir, ".fintual-listed-trades-wanted"), old, old);
    recordListedTradesWanted(true);
    expect(listedTradesComing(now + 60_000)).toBe(false);
  });
});
