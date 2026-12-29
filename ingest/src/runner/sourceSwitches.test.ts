import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IngestRunUnit, LiderFetchOutcome } from "nw-tracker-contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { saveSetupConfig, SOURCE_IDS, type SourceId } from "../setup/setupConfig.js";
import { ALL_ATOMS, ATOMS, atomSwitchedOff, runAtom } from "./atoms.js";
import { runMailPoll } from "./mailPoll.js";
import { runSourcesPoll, type SourcesPollOptions } from "./sourcesPoll.js";
import { fakeRunner } from "./testRunner.js";

const LANES = { parallel: false, parallelBankSessions: false };
const FULL: Extract<SourcesPollOptions, { profile: "full" }> = {
  profile: "full",
  dryRun: false,
  afpUnoFetch: { reason: "asked" },
  afcFetch: { reason: "asked" },
  payslips: { fetch: true, reason: "asked", period: "2031-01" },
  metlifeRead: { mode: "quote", reason: "asked" },
  recordLiderFetch: () => {},
  lanes: LANES,
};
const REGULAR: Extract<SourcesPollOptions, { profile: "regular" }> = {
  profile: "regular",
  dryRun: false,
  santanderFetch: { mode: "balance-poll", reason: "asked" },
  santanderVeto: () => null,
  groceryInboxCount: () => 0,
  metlifeRead: null,
  recordLiderFetch: () => {},
  liderFetch: { reason: "asked" },
  liderVeto: () => null,
  santanderPromosFetch: null,
  lanes: LANES,
};

function switchOff(...sources: SourceId[]): void {
  // Every other source answered yes: one the file does not name is off too.
  saveSetupConfig({ version: 1, sources: Object.fromEntries(SOURCE_IDS.map((s) => [s, { enabled: !sources.includes(s) }])) });
}

/** The scripts that need each source's own sign-in. What a source mails (MetLife's receipts) is the mail switch's. */
const SCRIPTS_OF: Partial<Record<SourceId, string[]>> = {
  santander: ["fetch:santander", "import:santander-movements", "import:checking-usd-movements", "import:santander-statements", "fetch:santander-promos"],
  lider: ["fetch:lider-bci", "import:lider-movements"],
  fintual: ["import:fintual-goals", "import:fintual-positions", "import:fintual-wallet", "fetch:fintual-catalog"],
  racional: ["fetch:racional", "import:racional-movements"],
  "afp-uno": ["fetch:afp-uno"],
  afc: ["fetch:afc"],
  buk: ["fetch:buk-payslips"],
  metlife: ["fetch:metlife"],
  buda: ["fetch:buda"],
};
const scriptsRun = (calls: string[]): Set<string> => new Set(calls.map((c) => c.split(" ")[0] ?? ""));

describe("a source switched off in cfraser/setup.json", () => {
  beforeEach(() => {
    process.env.CFRASER_CSV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "source-switches-"));
  });

  it("declares a source for every step that signs in somewhere, and for none of the server's own tasks", () => {
    const declared = Object.fromEntries(Object.entries(SCRIPTS_OF).map(([source, scripts]) => [source, [...scripts].sort()]));
    const found: Record<string, string[]> = {};
    for (const atom of ALL_ATOMS) if (atom.source) (found[atom.source] ??= []).push(atom.script);
    for (const scripts of Object.values(found)) scripts.sort();
    expect(found).toEqual(declared);
    expect(ALL_ATOMS.filter((a) => a.resource.startsWith("portal:") && !a.source).map((a) => a.id)).toEqual([]);
  });

  it("skips the step with its reason and records no step: a skip never passes for a run", async () => {
    switchOff("racional");
    const { x, calls, notes } = fakeRunner({ "fetch:racional": { inserted: 3 } });
    const outcome = await runAtom(x, ATOMS.racionalFetch, "run");
    expect(outcome).toMatchObject({ ok: true, skipped: "racional is switched off (npm run setup)", result: {} });
    expect(calls).toEqual([]);
    expect(x.steps).toEqual([]);
    expect(notes).toEqual(["=== fetch Racional (skipped — racional is switched off (npm run setup))"]);
    // Another source's step runs as ever.
    expect((await runAtom(x, ATOMS.afpUno, "apply")).skipped).toBeUndefined();
    expect(calls).toEqual(["fetch:afp-uno --apply"]);
  });

  it("with the AFC's sign-in off, the cartolas the mail brought are still sent, alone", async () => {
    const on = fakeRunner({});
    await runSourcesPoll(on.x, FULL);
    expect(scriptsRun(on.calls).has("import:afc-cartolas")).toBe(false);
    switchOff("afc");
    const off = fakeRunner({});
    await runSourcesPoll(off.x, FULL);
    expect(off.calls).toContain("import:afc-cartolas --apply");
    expect(scriptsRun(off.calls).has("fetch:afc")).toBe(false);
  });

  it("with no setup file, nothing is switched off", () => {
    for (const atom of ALL_ATOMS) expect(atomSwitchedOff(atom), atom.id).toBeNull();
  });

  it.each(Object.keys(SCRIPTS_OF) as SourceId[])("full poll without %s: its steps are left out, every other step runs, and the unit says why", async (source) => {
    const all = fakeRunner({ "import:racional-emails": { read_brokers: ["racional"] } });
    await runSourcesPoll(all.x, FULL);
    switchOff(source);
    const off = fakeRunner({ "import:racional-emails": { read_brokers: ["racional"] } });
    const units: IngestRunUnit[] = [];
    const recorded: LiderFetchOutcome[] = [];
    const result = await runSourcesPoll(off.x, { ...FULL, units, recordLiderFetch: (o) => void recorded.push(o) });
    // The promotions page is the regular poll's alone.
    const mine = SCRIPTS_OF[source]!.filter((s) => s !== "fetch:santander-promos");
    expect([...scriptsRun(all.calls)].filter((s) => !scriptsRun(off.calls).has(s)).sort()).toEqual([...mine].sort());
    expect(off.x.steps.every((s) => s.ok)).toBe(true);
    const skips = units.flatMap((u) => u.skipped ?? []).filter((k) => k.reason === `${source} is switched off (npm run setup)`);
    expect(skips.length).toBeGreaterThanOrEqual(mine.length);
    // A bank session that was not opened is no read of the bank: its state records nothing.
    if (source === "santander") expect(result.santander).toBeNull();
    if (source === "lider") expect({ lider: result.lider, recorded }).toEqual({ lider: null, recorded: [] });
  });

  it("regular poll: a bank read the server asked for is declined, and nothing of that bank is imported", async () => {
    switchOff("santander", "lider");
    const { x, calls, notes } = fakeRunner();
    const recorded: LiderFetchOutcome[] = [];
    const result = await runSourcesPoll(x, { ...REGULAR, santanderPromosFetch: { reason: "asked" }, recordLiderFetch: (o) => void recorded.push(o) });
    expect(result).toMatchObject({ santander: null, lider: null });
    expect(recorded).toEqual([]);
    expect([...scriptsRun(calls)].filter((s) => /santander|lider/.test(s))).toEqual([]);
    expect(notes).toContain("=== Santander balance poll (skipped — santander is switched off (npm run setup))");
    expect(notes).toContain("=== Santander promotions (skipped — santander is switched off (npm run setup))");
    expect(notes).toContain("=== fetch Lider BCI (hourly) (skipped — lider is switched off (npm run setup))");
    expect(notes).toContain("=== Lider BCI movements (hourly) (skipped — no Lider BCI listing was read this hour)");
  });

  it("mail off: no step that reads a mailbox runs in either poll, and the mail poll clears its due commands", async () => {
    switchOff("mail");
    const full = fakeRunner();
    await runSourcesPoll(full.x, FULL);
    const gmailScripts = new Set(ALL_ATOMS.filter((a) => a.resource === "gmail").map((a) => a.script));
    expect([...scriptsRun(full.calls)].filter((s) => gmailScripts.has(s))).toEqual([]);
    expect(full.calls).toContain("fetch:santander --min-interval=0");

    const mail = fakeRunner();
    const outcomes: { atom: string; ok: boolean }[][] = [];
    await runMailPoll(mail.x, { dryRun: false, manual: true, due: new Map(), brokersWithMailsWaiting: () => new Set(), recordOutcomes: (o) => void outcomes.push(o), lanes: LANES });
    expect([...scriptsRun(mail.calls)].filter((s) => gmailScripts.has(s))).toEqual([]);
    expect(mail.notes).toContain("=== Santander e-mail documents (skipped — mail is switched off (npm run setup))");
    expect(outcomes[0]?.find((o) => o.atom === "santander-docs")).toEqual({ atom: "santander-docs", ok: true });
  });
});
