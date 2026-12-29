import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { brokersWithMailsWaiting, listedTradesWanted, recordListedTradesWanted, recordMailsWaiting, rowsWaiting } from "./mailsWaiting.js";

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
});
