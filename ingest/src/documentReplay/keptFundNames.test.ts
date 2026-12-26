import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrokerNotificationsApplyDetails, BrokerNotificationsPayload } from "nw-tracker-contracts";
import { lookUpFundName } from "../brokers/tickerLookup.js";
import { sendWithKeptLookups } from "./keptFundNames.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-kept-names-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("gives each name's kept answer the mails there were when it was made, then sends every mail", async () => {
  const kept = await lookUpFundName("Vitest Harbor", [], { stored: false, read: async () => ({ quotes: [] }) });
  const row = (name: string) => ({ occurred_on: "2026-02-24", unknown_fund: { name, price: 1, lookup_due: true } });
  const sent: [string, string][][] = [];
  const arrived: string[][] = [];
  const mail = (message_id: string, occurred_at: string) => ({ message_id, occurred_at });
  const mails = { broker: "fintual", unclassified: [], notifications: [mail("before", "2026-02-24T12:00:00.000Z"), mail("after", "2097-01-01T12:00:00.000Z")] } as unknown as BrokerNotificationsPayload;
  const out = await sendWithKeptLookups(mails, async ({ notifications, fund_name_lookups: lookups = [] }) => {
    sent.push(lookups.map((l) => [l.name, l.result.status]));
    arrived.push(notifications.map((n) => n.message_id));
    return { broker: "fintual", planned: sent.length === 1 ? [row("Vitest Harbor"), row("Vitest Never Asked")] : [], written: 1, fund_names_resolved: lookups.map((l) => ({ name: l.name })) } as unknown as BrokerNotificationsApplyDetails;
  });
  expect(sent).toEqual([[], [["Vitest Harbor", "answered"]], [["Vitest Never Asked", "failed"]], []]);
  expect(kept.result.status).toBe("answered");
  expect(arrived).toEqual([["before", "after"], ["before"], ["before"], ["before", "after"]]);
  expect(out.second?.details).toMatchObject({ written: 3, fund_names_resolved: [{ name: "Vitest Harbor" }, { name: "Vitest Never Asked" }] });
});
