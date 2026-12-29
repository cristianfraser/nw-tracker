import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readCaseFile, type IngestRunUnit } from "nw-tracker-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSourcesPoll, type SourcesPollOptions } from "./sourcesPoll.js";
import { liderSignInNeeded, liderVeto, programPassesCheck, readLiderState, recordLiderFetch, reportedLiderState } from "./liderState.js";
import { INGEST_JOB_ENV, stepJobId } from "../serverApi.js";
import { runStepEnv, santanderVeto } from "./runRequest.js";
import { runStepRecord } from "./steps.js";
import { fakeRunner } from "./testRunner.js";

type HourlyPollOptions = Extract<SourcesPollOptions, { profile: "regular" }>;
type DailyPollOptions = Extract<SourcesPollOptions, { profile: "full" }>;

const NIGHTLY: DailyPollOptions = {
  profile: "full",
  dryRun: false,
  afpUnoFetch: null,
  afcFetch: null,
  payslips: null,
  metlifeRead: null,
  recordLiderFetch: () => {},
  // Lanes off: one step after another, the sequence `lanes.test.ts` compares the parallel runs with.
  lanes: { parallel: false, parallelBankSessions: false },
};

describe("runSourcesPoll, full profile", () => {
  it("runs the nightly sequence with the production flags", async () => {
    const { x, calls } = fakeRunner();
    const result = await runSourcesPoll(x, NIGHTLY);
    expect(calls).toEqual([
      "fetch:santander --min-interval=0",
      "fetch:santander-docs",
      "fetch:lider-boletas",
      "fetch:lider-statements",
      "fetch:fintual-docs",
      "fetch:fintual-certificado",
      "fetch:apple-mail",
      "fetch:afc-cartolas",
      "fetch:buk-payslip-mails",
      "import:cfraser-inbox",
      "import:santander-movements --wait-for-account",
      "import:checking-usd-movements --wait-for-account",
      "fetch:lider-bci --retry-turnstile",
      "import:lider-movements",
      "server-task cc_payment_mirrors",
      "server-task contribuciones_bills",
      "server-task mortgage_card_match_check",
      "import:transfer-mails",
      "import:term-deposits",
      "server-task transfer_notices_settle",
      "server-task incoming_wires_settle",
      "server-task term_deposits_settle",
      "import:payment-receipt-mails",
      "import:utility-bills",
      "server-task utility_bills_settle",
      "import:shipment-mails",
      "track:shipments",
      "import:mortgage-simulations",
      "import:metlife-receipts",
      "import:apple-mail",
      "fetch:emails",
      "fetch:fintual-catalog",
      "check:broker-emails",
      "import:fintual-positions --apply",
      "import:fintual-emails --apply",
      "import:fintual-cert --automatic --apply",
      "import:fintual-acciones --apply",
      "import:dj1929-broker-files --apply --waiting",
      "import:buda-history --apply",
      "fetch:buda --apply --scheduled",
      "import:fintual-wallet --apply",
      "import:racional-emails --apply",
      "import:fintual-goals --apply",
      "fetch:holiday-calendars",
      "fetch:market-sessions",
      "fetch:sec-issuers",
      "backup:db-mail",
      "import:santander-statements --apply",
      "server-task cc_payment_mirrors",
      "server-task cc_bank_cupo_check",
      "server-task ledger_integrity_check",
      "backup:cfraser",
    ]);
    expect(x.steps.map((s) => s.label)).toEqual(
      expect.arrayContaining(["Transfer mails", "Pair transfer notices", "Book incoming wires", "Utility bill mails", "Follow utility bills"])
    );
    expect(result.santander).toEqual({ mode: "nightly", outcome: "ok", note: null });
    expect(result.lider).toEqual({ mode: "nightly", outcome: "ok", note: null });
  });

  it("imports what is staged and goes on when the Lider fetch fails, naming a sign-in that needs a person", async () => {
    const waiting = fakeRunner({}, [], { "fetch:lider-bci": 3 });
    const result = await runSourcesPoll(waiting.x, NIGHTLY);
    expect(result.lider).toEqual({ mode: "nightly", outcome: "failed", note: "a person has to sign in (--hand-check)" });
    expect(waiting.calls).toContain("import:lider-movements");
    expect(waiting.calls).toContain("server-task cc_bank_cupo_check");
    expect(waiting.calls.at(-1)).toBe("backup:cfraser");
    const rejected = fakeRunner({}, ["fetch:lider-bci"]);
    expect((await runSourcesPoll(rejected.x, NIGHTLY)).lider).toEqual({ mode: "nightly", outcome: "failed", note: "exit 1" });
  });

  it("fetches Racional only when the e-mail check named it, and keeps going after a failure", async () => {
    const { x, calls } = fakeRunner({ "import:racional-emails": { read_brokers: ["racional"] } }, ["fetch:santander"]);
    const result = await runSourcesPoll(x, NIGHTLY);
    expect(calls.slice(-13)).toEqual([
      "import:racional-emails --apply",
      "import:fintual-goals --apply",
      "fetch:racional",
      "import:racional-movements --apply",
      "fetch:holiday-calendars",
      "fetch:market-sessions",
      "fetch:sec-issuers",
      "backup:db-mail",
      "import:santander-statements --apply",
      "server-task cc_payment_mirrors",
      "server-task cc_bank_cupo_check",
      "server-task ledger_integrity_check",
      "backup:cfraser",
    ]);
    expect(result.santander).toEqual({ mode: "nightly", outcome: "failed", note: null });
    expect(x.steps.filter((s) => !s.ok).map((s) => s.label)).toEqual(["fetch Santander"]);
  });

  it("reads AFP UNO only when the server asks", async () => {
    const asked = { reason: "no clean import since 2030-10-10" };
    const { x, calls } = fakeRunner();
    await runSourcesPoll(x, { ...NIGHTLY, afpUnoFetch: asked });
    expect(calls).toContain("fetch:afp-uno --apply");
    const quiet = fakeRunner();
    await runSourcesPoll(quiet.x, NIGHTLY);
    expect(quiet.calls.some((c) => c.includes("fetch:afp-uno"))).toBe(false);
  });

  it("reads the AFC when the server expects a contribution or a cartola mail was staged", async () => {
    const asked = { reason: "no AFC contribution for 2026-09 in the ledger yet", expected_period: "2026-09", overdue: false };
    const { x, calls } = fakeRunner();
    await runSourcesPoll(x, { ...NIGHTLY, afcFetch: asked });
    expect(calls).toContain("fetch:afc --apply --expect=2026-09");
    const overdue = fakeRunner();
    await runSourcesPoll(overdue.x, { ...NIGHTLY, afcFetch: { ...asked, overdue: true } });
    expect(overdue.calls).toContain("fetch:afc --apply --expect=2026-09 --overdue");
    const cartola = fakeRunner({ "fetch:afc-cartolas": { staged: 1 } });
    await runSourcesPoll(cartola.x, NIGHTLY);
    expect(cartola.calls).toContain("fetch:afc --apply");
    const quiet = fakeRunner();
    await runSourcesPoll(quiet.x, NIGHTLY);
    expect(quiet.calls.some((c) => c === "fetch:afc" || c.includes("fetch:afc --"))).toBe(false);
  });

  it("imports payslips when the server asks, reading the portal only when told to fetch", async () => {
    const fetched = fakeRunner();
    await runSourcesPoll(fetched.x, { ...NIGHTLY, payslips: { fetch: true, reason: "no payslip for 2030-09 yet", period: "2030-09" } });
    expect(fetched.calls.filter((c) => /buk-payslips|payroll|previred/.test(c))).toEqual([
      "fetch:buk-payslips --unless-read=2030-09",
      "parse:payroll-liquidaciones",
      "import:previred-indicators",
      "import:payroll-liquidaciones --no-strict",
    ]);
    const importOnly = fakeRunner();
    await runSourcesPoll(importOnly.x, { ...NIGHTLY, payslips: { fetch: false, reason: "payslip 2030-09 has no deposit paired yet", period: null } });
    expect(importOnly.calls.some((c) => c.startsWith("fetch:buk-payslips"))).toBe(false);
    expect(importOnly.calls).toContain("import:payroll-liquidaciones --no-strict");
    const quiet = fakeRunner();
    await runSourcesPoll(quiet.x, NIGHTLY);
    expect(quiet.calls.some((c) => /buk-payslips |payroll/.test(c))).toBe(false);
  });

  it("imports the payslips the night a payslip mail was staged, without reading the portal", async () => {
    const mailed = fakeRunner({ "fetch:buk-payslip-mails": { staged: 1 } });
    await runSourcesPoll(mailed.x, NIGHTLY);
    expect(mailed.calls.some((c) => c.startsWith("fetch:buk-payslips"))).toBe(false);
    expect(mailed.calls).toContain("parse:payroll-liquidaciones");
    expect(mailed.calls).toContain("import:payroll-liquidaciones --no-strict");
  });


  it("reads MetLife's portal only when the server asks, after the receipts", async () => {
    const quote = fakeRunner();
    await runSourcesPoll(quote.x, { ...NIGHTLY, metlifeRead: { mode: "quote", reason: "cuota of 2030-11 not quoted yet" } });
    const i = quote.calls.indexOf("import:metlife-receipts");
    expect(quote.calls[i + 1]).toBe("fetch:metlife --read");
    expect(quote.x.steps.map((s) => s.label)).toContain("MetLife read (quote)");
    const dry = fakeRunner();
    await runSourcesPoll(dry.x, { ...NIGHTLY, dryRun: true, metlifeRead: { mode: "posted", reason: "receipt for cuota 13" } });
    expect(dry.calls).toContain("fetch:metlife --read --dry-run");
    expect(dry.x.steps.map((s) => s.label)).toContain("MetLife read (posted) (dry run)");
  });

  it("reads MetLife's portal unasked the night its receipts step stored a receipt", async () => {
    const paid = fakeRunner({ "import:metlife-receipts": { staged: 1, inserted: 1 } });
    await runSourcesPoll(paid.x, NIGHTLY);
    expect(paid.calls[paid.calls.indexOf("import:metlife-receipts") + 1]).toBe("fetch:metlife --read");
    expect(paid.x.steps.map((s) => s.label)).toContain("MetLife read (posted)");
    const none = fakeRunner({ "import:metlife-receipts": { staged: 0 } });
    await runSourcesPoll(none.x, NIGHTLY);
    expect(none.calls).not.toContain("fetch:metlife --read");
  });

  it("opens no bank session in a dry run", async () => {
    const { x, calls } = fakeRunner();
    expect((await runSourcesPoll(x, { ...NIGHTLY, dryRun: true })).santander).toBeNull();
    expect(calls.some((c) => c.split(" ")[0] === "fetch:santander" || c.includes("cc_bank_cupo_check"))).toBe(false);
    expect(calls.some((c) => c.startsWith("fetch:lider-bci"))).toBe(false);
    expect(calls).toContain("import:lider-movements --dry-run");
    // The settle tasks report what they would do; the server rolls them back.
    expect(calls).toEqual(
      expect.arrayContaining([
        "server-task transfer_notices_settle --dry-run",
        "server-task incoming_wires_settle --dry-run",
        "server-task utility_bills_settle --dry-run",
      ])
    );
  });
});

const HOURLY: HourlyPollOptions = {
  profile: "regular",
  dryRun: false,
  santanderFetch: null,
  santanderVeto: () => null,
  groceryInboxCount: () => 0,
  metlifeRead: null,
  recordLiderFetch: () => {},
  liderFetch: null,
  liderVeto: () => null,
  santanderPromosFetch: { reason: "the day's read" },
  lanes: { parallel: false, parallelBankSessions: false },
};

const SETTLES = ["server-task transfer_notices_settle", "server-task incoming_wires_settle", "server-task term_deposits_settle"];
const TAIL = ["track:shipments", "import:fintual-wallet --apply", "fetch:santander-promos"];

describe("runSourcesPoll, regular profile", () => {
  it("fetches no mail, and in a quiet hour only settles, tracks carriers and reads the wallet and promotions", async () => {
    const { x, calls, notes } = fakeRunner();
    expect(await runSourcesPoll(x, HOURLY)).toEqual({ santander: null, lider: null, activity: false });
    expect(calls).toEqual([...SETTLES, ...TAIL]);
    expect(notes).toContain("=== inbox pipeline (skipped — nothing new staged)");
    expect(notes).toContain("=== Follow utility bills (skipped — no bank lines landed this hour)");
  });

  it("settles the stored notices and wires every hour, and bills when bank lines landed, without the overdue alarm, which stays the nightly's", async () => {
    // A grocery photo ran the inbox pipeline: charges may have landed, so the stored bills are followed.
    const { x, calls } = fakeRunner();
    await runSourcesPoll(x, { ...HOURLY, groceryInboxCount: () => 1 });
    const labels = x.steps.map((s) => s.label);
    expect(labels.indexOf("Pair transfer notices")).toBeGreaterThan(-1);
    expect(labels.indexOf("Book incoming wires")).toBe(labels.indexOf("Pair transfer notices") + 1);
    expect(calls).toEqual(["import:cfraser-inbox", ...SETTLES, "server-task utility_bills_settle --no-alarms", ...TAIL]);
    expect(labels).toContain("Follow utility bills");
    const dry = fakeRunner();
    await runSourcesPoll(dry.x, { ...HOURLY, dryRun: true });
    expect(dry.calls).toEqual(
      expect.arrayContaining([
        "server-task transfer_notices_settle --dry-run",
        "server-task incoming_wires_settle --dry-run",
        "server-task utility_bills_settle --no-alarms --dry-run",
      ])
    );
    // The nightly runs the bill settle with its alarm.
    const nightly = fakeRunner();
    await runSourcesPoll(nightly.x, NIGHTLY);
    expect(nightly.calls).toContain("server-task utility_bills_settle");
    expect(nightly.calls).not.toContain("server-task utility_bills_settle --no-alarms");
  });

  it("counts what the settle tasks wrote as activity: movements from mail, wires booked, bills filed", async () => {
    for (const task of ["server-task transfer_notices_settle", "server-task incoming_wires_settle"]) {
      const { x } = fakeRunner({ [task]: { inserted: 1 } });
      expect((await runSourcesPoll(x, HOURLY)).activity).toBe(true);
    }
    // Bills are followed when the Lider listing wrote rows; a bill filed then is activity.
    const lider = { liderFetch: { mode: "poll" as const, reason: "hourly" } };
    const filed = fakeRunner({ "import:lider-movements": { inserted: 1 }, "server-task utility_bills_settle": { inserted: 1 } });
    expect((await runSourcesPoll(filed.x, { ...HOURLY, ...lider })).activity).toBe(true);
    expect(filed.calls).toContain("server-task utility_bills_settle --no-alarms");
    const quiet = fakeRunner();
    expect((await runSourcesPoll(quiet.x, HOURLY)).activity).toBe(false);
    expect(quiet.calls).not.toContain("server-task utility_bills_settle --no-alarms");
  });

  it("follows the bills when a balance poll read a listing", async () => {
    const { x, calls } = fakeRunner({ "fetch:santander": { fetch: ["card-movements"], differs: false } });
    await runSourcesPoll(x, { ...HOURLY, santanderFetch: { mode: "balance-poll", reason: "hourly" } });
    expect(calls).toContain("server-task utility_bills_settle --no-alarms");
  });

  it("reads MetLife's portal only when the server asks, counting a write as activity", async () => {
    const quiet = fakeRunner({ "fetch:metlife": { inserted: 0, staged: 0 } });
    const posted = { mode: "posted" as const, reason: "receipt for cuota 13, not in the ledger" };
    expect((await runSourcesPoll(quiet.x, { ...HOURLY, metlifeRead: posted })).activity).toBe(false);
    expect(quiet.calls).toEqual([...SETTLES, "track:shipments", "fetch:metlife --read", "import:fintual-wallet --apply", "fetch:santander-promos"]);
    expect(quiet.x.steps.map((s) => s.label)).toContain("MetLife read (posted)");
    const wrote = fakeRunner({ "fetch:metlife": { inserted: 1, staged: 0 } });
    expect((await runSourcesPoll(wrote.x, { ...HOURLY, metlifeRead: posted })).activity).toBe(true);
    const quoted = fakeRunner({ "fetch:metlife": { inserted: 0, staged: 1 } });
    expect((await runSourcesPoll(quoted.x, { ...HOURLY, metlifeRead: { mode: "quote", reason: "the 11th" } })).activity).toBe(true);
    const dry = fakeRunner();
    await runSourcesPoll(dry.x, { ...HOURLY, dryRun: true, metlifeRead: posted });
    expect(dry.calls).toContain("fetch:metlife --read --dry-run");
  });


  it("tracks the carriers every hour and counts a carrier reading as activity", async () => {
    const quiet = fakeRunner({ "track:shipments": { inserted: 0 } });
    expect((await runSourcesPoll(quiet.x, HOURLY)).activity).toBe(false);
    expect(quiet.calls).toContain("track:shipments");
    expect(quiet.calls).not.toContain("import:shipment-mails");
    const read = fakeRunner({ "track:shipments": { inserted: 1 } });
    expect((await runSourcesPoll(read.x, HOURLY)).activity).toBe(true);
    const dry = fakeRunner();
    await runSourcesPoll(dry.x, { ...HOURLY, dryRun: true });
    expect(dry.calls).toContain("track:shipments --dry-run");
  });

  it("reads the Fintual wallet every hour and counts a booked interest credit as activity", async () => {
    const quiet = fakeRunner({ "import:fintual-wallet": { inserted: 0 } });
    expect((await runSourcesPoll(quiet.x, HOURLY)).activity).toBe(false);
    const booked = fakeRunner({ "import:fintual-wallet": { inserted: 1 } });
    expect((await runSourcesPoll(booked.x, HOURLY)).activity).toBe(true);
  });

  it("runs a photo waiting in the grocery inbox through the pipeline", async () => {
    const { x, calls } = fakeRunner();
    await runSourcesPoll(x, { ...HOURLY, groceryInboxCount: () => 1 });
    expect(calls).toContain("import:cfraser-inbox");
  });

  it("reads nothing more when every balance agrees", async () => {
    const { x, calls } = fakeRunner({ "fetch:santander": { fetch: [], differs: false } });
    const result = await runSourcesPoll(x, { ...HOURLY, santanderFetch: { mode: "balance-poll", reason: "hourly" } });
    expect(result.santander).toEqual({ mode: "balance-poll", outcome: "ok", note: "every product agrees" });
    expect(calls).toEqual(["fetch:santander --balance-poll", ...SETTLES, ...TAIL]);
  });

  it("imports the listings the poll read, then judges again", async () => {
    const { x, calls } = fakeRunner({
      "fetch:santander": { fetch: ["card-movements", "checking-movements", "checking-usd-movements"], differs: true },
    });
    const result = await runSourcesPoll(x, { ...HOURLY, santanderFetch: { mode: "balance-poll", reason: "hourly" } });
    expect(result).toEqual({
      santander: { mode: "balance-poll", outcome: "ok", note: "read card-movements, checking-movements, checking-usd-movements" },
      lider: null,
      activity: true,
    });
    expect(calls).toEqual([
      "fetch:santander --balance-poll",
      "import:santander-movements --wait-for-account",
      "import:checking-usd-movements --wait-for-account",
      "server-task cc_payment_mirrors",
      "server-task contribuciones_bills",
      "import:cfraser-inbox",
      "server-task cc_bank_cupo_check --recheck=santander",
      ...SETTLES,
      "server-task utility_bills_settle --no-alarms",
      ...TAIL,
    ]);
  });

  it("judges again a difference no listing can explain (the cuenta vista)", async () => {
    const { x, calls } = fakeRunner({
      "fetch:santander": { fetch: [], differs: true },
    });
    await runSourcesPoll(x, { ...HOURLY, santanderFetch: { mode: "balance-poll", reason: "hourly" } });
    expect(calls).toContain("server-task cc_bank_cupo_check --recheck=santander");
    expect(calls).not.toContain("import:cfraser-inbox");
  });

  it("declines a requested poll it cannot safely make", async () => {
    const { x, calls, notes } = fakeRunner();
    const result = await runSourcesPoll(x, {
      ...HOURLY,
      santanderFetch: { mode: "balance-poll", reason: "hourly" },
      santanderVeto: () => "login latched off after a credentials rejection or a confirmation step",
    });
    expect(result.santander).toEqual({
      mode: "balance-poll",
      outcome: "vetoed",
      note: "login latched off after a credentials rejection or a confirmation step",
    });
    expect(calls).not.toContain("fetch:santander --balance-poll");
    expect(notes).toContain("=== Santander balance poll (skipped — declined — login latched off after a credentials rejection or a confirmation step)");
  });
});

describe("runSourcesPoll, regular profile — skipped steps on the run's units", () => {
  const skippedOf = (units: IngestRunUnit[], id: string) => units.find((u) => u.id === id)?.skipped;

  it("records why the server left the bank reads out, and the gates that closed after them", async () => {
    const units: IngestRunUnit[] = [];
    const { x, calls } = fakeRunner();
    await runSourcesPoll(x, {
      ...HOURLY,
      units,
      santanderSkip: "the 22:00 run starts in 30 min and reads it (clearance 45 min)",
      liderSkip: "the site was tried 10 min ago (gap 35 min)",
    });
    expect(calls.some((c) => c.startsWith("fetch:santander ") || c.includes("lider-bci"))).toBe(false);
    expect(skippedOf(units, "santander")).toEqual([
      { label: "Santander balance poll", reason: "the 22:00 run starts in 30 min and reads it (clearance 45 min)" },
    ]);
    expect(skippedOf(units, "lider-fetch")).toEqual([{ label: "fetch Lider BCI (hourly)", reason: "the site was tried 10 min ago (gap 35 min)" }]);
    expect(skippedOf(units, "lider-import")).toEqual([{ label: "Lider BCI movements (hourly)", reason: "no Lider BCI listing was read this hour" }]);
    expect(skippedOf(units, "imports")?.map((k) => k.label)).toContain("inbox pipeline");
    // Skips are never steps: the report lists only what ran.
    expect(x.steps.some((st) => st.label === "Santander balance poll" || st.label === "inbox pipeline")).toBe(false);
  });
});

describe("runSourcesPoll, regular profile — Lider BCI", () => {
  const asked = { reason: "hourly: the Lider BCI card's open cycle and cupo" };

  it("reads, imports and judges the capture when the server asks; rows written are activity", async () => {
    const { x, calls } = fakeRunner({ "import:lider-movements": { inserted: 2 } });
    const result = await runSourcesPoll(x, { ...HOURLY, liderFetch: asked });
    expect(result.lider).toEqual({ mode: "poll", outcome: "ok", note: null });
    expect(result.activity).toBe(true);
    expect(calls).toEqual([
      "fetch:lider-bci",
      "import:lider-movements",
      "server-task contribuciones_bills",
      "server-task cc_bank_cupo_check",
      ...SETTLES,
      "server-task utility_bills_settle --no-alarms",
      ...TAIL,
    ]);
  });

  it("is quiet when the listing wrote nothing, and judges once when Santander differs too", async () => {
    const quiet = fakeRunner();
    expect((await runSourcesPoll(quiet.x, { ...HOURLY, liderFetch: asked })).activity).toBe(false);
    expect(quiet.calls).not.toContain("server-task contribuciones_bills");
    const both = fakeRunner({ "fetch:santander": { fetch: [], differs: true } });
    await runSourcesPoll(both.x, { ...HOURLY, liderFetch: asked, santanderFetch: { mode: "balance-poll", reason: "hourly" } });
    expect(both.calls.filter((c) => c.includes("cc_bank_cupo_check"))).toEqual(["server-task cc_bank_cupo_check --recheck=santander"]);
  });

  it("declines a requested read while a latch stands, and reads nothing unasked", async () => {
    const { x, calls, notes } = fakeRunner();
    const result = await runSourcesPoll(x, { ...HOURLY, liderFetch: asked, liderVeto: () => "login latched off after the clave was rejected" });
    expect(result.lider).toEqual({ mode: "poll", outcome: "vetoed", note: "login latched off after the clave was rejected" });
    expect(calls.some((c) => c.includes("lider-bci") || c.includes("lider-movements"))).toBe(false);
    expect(notes).toContain("=== fetch Lider BCI (hourly) (skipped — declined — login latched off after the clave was rejected)");
    const unasked = fakeRunner();
    await runSourcesPoll(unasked.x, HOURLY);
    expect(unasked.calls.some((c) => c.includes("lider-bci"))).toBe(false);
  });

  it("names a check the program did not pass", async () => {
    const { x } = fakeRunner({}, [], { "fetch:lider-bci": 5 });
    expect((await runSourcesPoll(x, { ...HOURLY, liderFetch: asked })).lider).toEqual({ mode: "poll", outcome: "turnstile", note: "Cloudflare Turnstile did not pass" });
  });

  it("names a sign-in that needs a person", async () => {
    const { x } = fakeRunner({}, [], { "fetch:lider-bci": 3 });
    expect((await runSourcesPoll(x, { ...HOURLY, liderFetch: asked })).lider).toEqual({
      mode: "poll",
      outcome: "failed",
      note: "a person has to sign in (--hand-check)",
    });
  });
});

describe("Lider state", () => {
  const now = new Date("2026-09-30T15:00:00Z");
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-lider-state-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const latch = (name: string, at: Date) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "{}");
    fs.utimesSync(file, at, at);
  };

  const handCheckOnly = () => fs.writeFileSync(path.join(dir, "lider-fetch.json"), '{"solve_bot_check":false}');

  it("records attempts and successes, never a vetoed read", () => {
    expect(readLiderState(dir)).toEqual({ last_attempt_at: null, last_success_at: null, latched: null });
    recordLiderFetch({ mode: "poll", outcome: "vetoed", note: "x" }, now, dir);
    expect(readLiderState(dir).last_attempt_at).toBeNull();
    recordLiderFetch({ mode: "nightly", outcome: "ok", note: null }, new Date("2026-09-30T01:00:00Z"), dir);
    recordLiderFetch({ mode: "poll", outcome: "failed", note: "exit 1" }, new Date("2026-09-30T14:40:00Z"), dir);
    expect(readLiderState(dir)).toEqual({
      last_attempt_at: "2026-09-30T14:40:00.000Z",
      last_success_at: "2026-09-30T01:00:00.000Z",
      latched: null,
    });
    expect(liderVeto(readLiderState(dir), now)).toBe("last attempt 20 min ago — waiting 35 min");
  });

  it("reads the fetcher's latches: a rejected clave until a later success, a wait for a person until the fetcher ends it", () => {
    handCheckOnly();
    latch(".lider-hand-check-needed.json", new Date("2026-08-30T02:00:00Z"));
    expect(readLiderState(dir).latched).toBe("hand_check");
    expect(liderVeto(readLiderState(dir), now)).toContain("--hand-check");
    latch(".lider-login-rejected.json", new Date("2026-09-30T03:00:00Z"));
    expect(readLiderState(dir).latched).toBe("login_rejected");
    recordLiderFetch({ mode: "nightly", outcome: "ok", note: null }, new Date("2026-09-30T04:00:00Z"), dir);
    fs.rmSync(path.join(dir, ".lider-hand-check-needed.json"));
    expect(readLiderState(dir).latched).toBeNull();
  });

  it("solve_bot_check decides which latch counts: the failed check for 20 h when on, the wait for a person when off", () => {
    const failedAt = new Date("2026-09-30T02:00:00Z");
    latch(".lider-turnstile-failed.json", failedAt);
    latch(".lider-hand-check-needed.json", failedAt);
    const config = (text: string) => fs.writeFileSync(path.join(dir, "lider-fetch.json"), text);
    config('{"solve_bot_check":false}');
    expect(readLiderState(dir, now).latched).toBe("hand_check");
    expect(liderSignInNeeded(dir)).toBe(true);
    for (const text of ['{"rut":"11111111-1"}', '{"solve_bot_check":true}']) {
      config(text);
      expect(readLiderState(dir, now).latched).toBe("turnstile");
      expect(liderSignInNeeded(dir)).toBe(false);
    }
    expect(readLiderState(dir, new Date("2026-09-30T22:01:00Z")).latched).toBeNull();
  });

  it("reads the switch as the fetcher does: on when absent, and anything but a boolean throws naming the file", () => {
    const file = path.join(dir, "lider-fetch.json");
    for (const c of readCaseFile<{ file: string | null; expect: boolean | "throws" }[]>("liderBotCheckSwitchCases.json")) {
      if (c.file === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, c.file);
      if (c.expect === "throws") {
        expect(() => programPassesCheck(dir), c.file ?? "").toThrow(/lider-fetch\.json/);
        expect(() => readLiderState(dir, now)).toThrow(/lider-fetch\.json/);
      } else expect(programPassesCheck(dir), c.file ?? "no file").toBe(c.expect);
    }
  });

  it("a broken file leaves Lider out of the report, said in the log, and vetoes nothing: the fetcher refuses it", () => {
    fs.writeFileSync(path.join(dir, "lider-fetch.json"), "{");
    const lines: string[] = [];
    const state = reportedLiderState((line) => lines.push(line), dir);
    expect(state).toBeNull();
    expect(lines).toEqual([expect.stringContaining("lider-fetch.json")]);
    expect(liderVeto(state, now)).toBeNull();
    // A rejected clave still stops the read, whatever the file holds.
    latch(".lider-login-rejected.json", now);
    expect(liderVeto(reportedLiderState(() => {}, dir), now)).toContain("rejected");
  });

  it("needs a sign-in by hand before the first one, and whenever the fetcher asked for one", () => {
    handCheckOnly();
    expect(liderSignInNeeded(dir)).toBe(true);
    fs.mkdirSync(path.join(dir, ".lider-browser-profile"));
    expect(liderSignInNeeded(dir)).toBe(false);
    latch(".lider-hand-check-needed.json", now);
    expect(liderSignInNeeded(dir)).toBe(true);
  });
});

it("a poll the server never answered reads nothing", async () => {
  const { x, calls } = fakeRunner({ "fetch:santander": {} }, ["fetch:santander"]);
  const result = await runSourcesPoll(x, { ...HOURLY, santanderFetch: { mode: "balance-poll", reason: "hourly" } });
  expect(result.santander).toEqual({ mode: "balance-poll", outcome: "failed", note: "the server never answered" });
  expect(calls).not.toContain("import:santander-movements --wait-for-account");
});

describe("manual runs skip the preventive guards", () => {
  const asked = { reason: "hourly: the Lider BCI card's open cycle and cupo" };
  const now = new Date("2026-09-30T15:00:00Z");
  const markers = { last_catch_up_attempt_at: null, last_payday_attempt_ymd: null };

  it("santanderVeto: the gap is skipped, the latch stands", () => {
    const recent = { last_attempt_at: "2026-09-30T14:40:00.000Z", last_success_at: null, login_latched: false, ...markers };
    expect(santanderVeto(recent, now)).toMatch(/waiting/);
    expect(santanderVeto(recent, now, true)).toBeNull();
    expect(santanderVeto({ ...recent, login_latched: true }, now, true)).toMatch(/latched/);
  });

  it("liderVeto: the gap and the Turnstile latch are skipped, a rejected clave and a wait for a person stand", () => {
    const recent = { last_attempt_at: "2026-09-30T14:40:00.000Z", last_success_at: null, latched: null } as const;
    expect(liderVeto(recent, now)).toMatch(/waiting/);
    expect(liderVeto(recent, now, true)).toBeNull();
    expect(liderVeto({ ...recent, latched: "turnstile" }, now)).toMatch(/Turnstile/);
    expect(liderVeto({ ...recent, latched: "turnstile" }, now, true)).toBeNull();
    expect(liderVeto({ ...recent, latched: "hand_check" }, now, true)).toMatch(/person/);
    expect(liderVeto({ ...recent, latched: "login_rejected" }, now, true)).toMatch(/rejected/);
  });

  it("the hourly balance poll and Lider read pass their guard-skipping flags only when manual", async () => {
    for (const manual of [false, true]) {
      const { x, calls } = fakeRunner({ "fetch:santander": { fetch: [], differs: false } });
      await runSourcesPoll(x, { ...HOURLY, manual, santanderFetch: { mode: "balance-poll", reason: "hourly" }, liderFetch: asked });
      expect(calls.includes("fetch:santander --balance-poll --min-interval=0")).toBe(manual);
      expect(calls.includes("fetch:santander --balance-poll")).toBe(!manual);
      expect(calls.includes("fetch:lider-bci --retry-turnstile")).toBe(manual);
      expect(calls.includes("fetch:lider-bci")).toBe(!manual);
    }
  });

  it("a manual daily poll lifts each portal's gap; a scheduled one keeps it", async () => {
    for (const manual of [false, true]) {
      const { x, calls } = fakeRunner({ "import:racional-emails": { read_brokers: ["racional"] } });
      await runSourcesPoll(x, {
        ...NIGHTLY,
        manual,
        afpUnoFetch: { reason: "every night" },
        afcFetch: { reason: "no AFC contribution for 2026-09 in the ledger yet", expected_period: "2026-09", overdue: false },
        payslips: { fetch: true, reason: "no payslip for 2030-09 yet", period: "2030-09" },
        metlifeRead: { mode: "quote", reason: "cuota of 2030-11 not quoted yet" },
      });
      const gap = manual ? " --min-interval=0" : "";
      expect(calls).toContain(`fetch:afp-uno --apply${gap}`);
      expect(calls).toContain(`fetch:afc --apply${gap} --expect=2026-09`);
      expect(calls).toContain(`fetch:racional${gap}`);
      expect(calls).toContain(`fetch:buk-payslips --unless-read=2030-09${gap}`);
      expect(calls).toContain(`fetch:metlife --read${gap}`);
      expect(calls).toContain("fetch:santander --min-interval=0");
    }
  });

  it("the hourly and the daily poll send Fintual's mails again after its wallet read sent the list they wait for", async () => {
    for (const [poll, sends] of [[HOURLY, 1], [NIGHTLY, 2]] as const) {
      const { x, calls } = fakeRunner({ "import:fintual-wallet": { listed_trades_sent: true } });
      await runSourcesPoll(x, poll);
      expect(calls.filter((c) => c === "import:fintual-emails --apply")).toHaveLength(sends);
      expect(calls.lastIndexOf("import:fintual-emails --apply")).toBeGreaterThan(calls.indexOf("import:fintual-wallet --apply"));
    }
  });

  it("the daily poll sends Racional's mails again after its list when some waited", async () => {
    for (const [mails_waiting, sends] of [[1, 2], [0, 1]] as const) {
      const { x, calls } = fakeRunner({ "import:racional-emails": { read_brokers: ["racional"], mails_waiting } });
      await runSourcesPoll(x, NIGHTLY);
      expect(calls.filter((c) => c === "import:racional-emails --apply")).toHaveLength(sends);
      if (mails_waiting > 0) expect(calls.lastIndexOf("import:racional-emails --apply")).toBeGreaterThan(calls.indexOf("import:racional-movements --apply"));
    }
  });

  it("the daily poll sends a Racional list with a held row again without a crawl", async () => {
    for (const [racional_lists_staged, sends] of [[1, 1], [0, 0]] as const) {
      const { x, calls } = fakeRunner({ "import:racional-emails": { read_brokers: [], racional_lists_staged } });
      await runSourcesPoll(x, NIGHTLY);
      expect(calls.filter((c) => c === "import:racional-movements --apply")).toHaveLength(sends);
      expect(calls.some((c) => c.startsWith("fetch:racional"))).toBe(false);
    }
  });

  it("a manual hourly MetLife read lifts the fetcher's gap", async () => {
    for (const manual of [false, true]) {
      const { x, calls } = fakeRunner();
      await runSourcesPoll(x, { ...HOURLY, manual, metlifeRead: { mode: "posted", reason: "receipt for cuota 13" } });
      expect(calls).toContain(`fetch:metlife --read${manual ? " --min-interval=0" : ""}`);
    }
  });

  it("the daily Santander session always passes --min-interval=0", async () => {
    const { x, calls } = fakeRunner();
    await runSourcesPoll(x, NIGHTLY);
    expect(calls.some((c) => c === "fetch:santander --min-interval=0")).toBe(true);
  });
});

describe("santanderVeto", () => {
  const now = new Date("2026-09-30T15:00:00Z");
  const markers = {};
  it("declines when latched or tried less than 35 min ago", () => {
    expect(santanderVeto({ last_attempt_at: null, last_success_at: null, login_latched: true, ...markers }, now)).toMatch(/latched/);
    expect(
      santanderVeto({ last_attempt_at: "2026-09-30T14:40:00.000Z", last_success_at: null, login_latched: false, ...markers }, now)
    ).toBe("last attempt 20 min ago — waiting 35 min");
    expect(santanderVeto({ last_attempt_at: "2026-09-30T14:20:00.000Z", last_success_at: null, login_latched: false, ...markers }, now)).toBeNull();
  });
});

describe("runStepRecord", () => {
  it("keeps a passed step's notices and drops its problems", () => {
    expect(runStepRecord("inbox pipeline", true, 4, { problems: ["stale"], notices: ["Not fetched: A.pdf is over the 25 MB bound"] })).toEqual({
      label: "inbox pipeline",
      ok: true,
      seconds: 4,
      notices: ["Not fetched: A.pdf is over the 25 MB bound"],
    });
  });

  it("keeps a failed step's problems and notices, and leaves out empty lists", () => {
    expect(runStepRecord("inbox pipeline", false, 4, { problems: ["x"], notices: ["n"] })).toEqual({
      label: "inbox pipeline",
      ok: false,
      seconds: 4,
      problems: ["x"],
      notices: ["n"],
    });
    expect(runStepRecord("fetch", true, 1, { notices: [] })).toEqual({ label: "fetch", ok: true, seconds: 1 });
  });

  it("folds a burst past the bound into one closing line, so the report stays valid and says how many", () => {
    const notices = Array.from({ length: 60 }, (_, i) => `Not fetched: DOC-${i}.pdf is over the 25 MB bound`);
    const step = runStepRecord("inbox pipeline", true, 4, { notices });
    expect(step.notices).toHaveLength(50);
    expect(step.notices?.[48]).toBe("Not fetched: DOC-48.pdf is over the 25 MB bound");
    expect(step.notices?.[49]).toBe("… and 11 more notice(s): see the run log");
  });
});

describe("runStepEnv", () => {
  it("names the run's queue job to its steps, and no stale job when the run has none", () => {
    const base = { PATH: "/bin", [INGEST_JOB_ENV]: "7" };
    expect(runStepEnv({ job_id: 42 }, base)).toEqual({ PATH: "/bin", [INGEST_JOB_ENV]: "42" });
    expect(runStepEnv({ job_id: null }, base)).toEqual({ PATH: "/bin" });
    expect(stepJobId(runStepEnv({ job_id: 42 }, base))).toBe(42);
    expect(stepJobId({})).toBeUndefined();
    expect(() => stepJobId({ [INGEST_JOB_ENV]: "x" })).toThrow(/job id/);
  });
});
