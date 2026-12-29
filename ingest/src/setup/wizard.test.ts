import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ingestRunRequestSchema } from "nw-tracker-contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { afcLoginMethod } from "../config.js";
import type { MailInbox } from "../email/emailConfig.js";
import { fakeSecurity } from "../fakeSecurity.testHelper.js";
import { keychainStore, type KeychainStore } from "../keychain.js";
import { runRequestedRun } from "../runner/runRequest.js";
import type { StepRunner } from "../runner/steps.js";
import { loadSetupConfig, saveSetupConfig, sourceSwitchedOff } from "./setupConfig.js";
import { TerminalClosedError, type Terminal } from "./terminal.js";
import { runBudaKeySetup, runSetupWizard, type FintualSignIn, type MailCheckResult, type SetupDeps } from "./wizard.js";

const RUT = "12345678-5";

/** A terminal that answers from a script, in order; a question past the script's end fails the test. */
function scripted(answers: readonly string[]) {
  const queue = [...answers];
  const printed: string[] = [];
  const questions: string[] = [];
  const next = (question: string): string => {
    questions.push(question);
    printed.push(question);
    const answer = queue.shift();
    if (answer === undefined) throw new Error(`no answer scripted for: ${question}`);
    return answer;
  };
  const terminal: Terminal = { say: (line = "") => void printed.push(line), ask: async (q) => next(q).trim(), askSecret: async (q) => next(q) };
  return { terminal, questions, text: () => printed.join("\n"), left: () => queue.length };
}

function fakeKeychain(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  const stored: string[] = [];
  const keychain: KeychainStore = {
    remove: (service, account) => void items.delete(`${service}/${account}`),
    storedAccount: (service, account) => (items.has(`${service}/${account}`) ? account : null),
    store: (service, account, secret) => {
      stored.push(`${service}/${account}`);
      items.set(`${service}/${account}`, secret);
    },
  };
  return { keychain, items, stored };
}

/** A mail check that answers from a list, then passes; it records the inboxes it was asked to open. */
function fakeChecks(results: MailCheckResult[] = []) {
  const checked: MailInbox[] = [];
  const passwords: (string | null)[] = [];
  return {
    checked,
    passwords,
    checks: {
      mail: async (inbox: MailInbox, password: string | null): Promise<MailCheckResult> => {
        checked.push(inbox);
        passwords.push(password);
        return results.shift() ?? { ok: true };
      },
    },
  };
}

let dir: string;
/** A folder with nothing set up: each first run needs its own. */
function freshFolder(): void {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-wizard-"));
  process.env.CFRASER_CSV_DIR = dir;
}
const readJson = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
const exists = (name: string): boolean => fs.existsSync(path.join(dir, name));

/** A Fintual sign-in that fails with each listed message in turn, then succeeds. */
function fakeFintual(opts: { failures?: string[] } = {}) {
  const failures = [...(opts.failures ?? [])];
  const signIns: string[] = [];
  const signIn: FintualSignIn = async (email) => {
    const failure = failures.shift();
    if (failure !== undefined) throw new Error(failure);
    signIns.push(email);
  };
  return { signIn, signIns };
}

async function run(
  answers: readonly string[],
  opts: { keychain?: Pick<ReturnType<typeof fakeKeychain>, "items">; checks?: ReturnType<typeof fakeChecks>; fintual?: ReturnType<typeof fakeFintual>; platform?: NodeJS.Platform; readerFails?: string; prerequisites?: SetupDeps["prerequisites"] } = {}
) {
  const t = scripted(answers);
  // A copy of the Keychain handed in (an earlier run's result holds one), so each run records its own writes.
  const k = fakeKeychain(opts.keychain ? Object.fromEntries(opts.keychain.items) : {});
  const c = opts.checks ?? fakeChecks();
  const f = opts.fintual ?? fakeFintual();
  let readerInstalls = 0;
  const installLiderReader = (): void => {
    readerInstalls++;
    if (opts.readerFails !== undefined) throw new Error(opts.readerFails);
  };
  const outcome = await runSetupWizard({ terminal: t.terminal, keychain: k.keychain, checks: c.checks, fintualSignIn: f.signIn, installLiderReader, prerequisites: opts.prerequisites ?? (() => []), platform: opts.platform ?? "darwin" });
  expect(t.left(), "every scripted answer was asked for").toBe(0);
  return { outcome, ...t, ...k, ...c, signIns: f.signIns, readerInstalls };
}

/** Why the runner leaves the lender's receipts out, in a sources poll of this installation; none when it reads them. */
const lenderSkips = async (): Promise<string[]> => [...new Set(await runSkips(/mortgage|cuota|credit/))];

/** The reasons matching `wanted` for which a sources poll of this installation leaves steps out. */
async function runSkips(wanted: RegExp, passphraseStored = false): Promise<string[]> {
  const runner: StepRunner = {
    steps: [],
    note: () => {},
    skip: () => {},
    async step(label) {
      const record = { label, ok: true, seconds: 0 };
      runner.steps.push(record);
      return { ok: true, code: 0, timedOut: false, result: {}, record };
    },
  };
  const request = ingestRunRequestSchema.parse({ run_id: 1, kind: "nightly", reason: "vitest", santander_fetch: null });
  const completion = await runRequestedRun(request, { makeRunner: () => runner, backupPassphraseStored: () => passphraseStored, gates: { dryRun: true, parallelLanes: true, parallelBankSessions: false } });
  return (completion.units ?? []).flatMap((u) => u.skipped ?? []).map((k) => k.reason).filter((reason) => wanted.test(reason));
}

/** The wizard over the real Keychain store on a `security` that matches accounts letter for letter. */
async function runOnKeychain(answers: readonly string[], security: ReturnType<typeof fakeSecurity>) {
  const t = scripted(answers);
  await runSetupWizard({ terminal: t.terminal, keychain: keychainStore(security.run), checks: fakeChecks().checks, fintualSignIn: fakeFintual().signIn, installLiderReader: () => undefined, prerequisites: () => [], platform: "darwin" });
  expect(t.left(), "every scripted answer was asked for").toBe(0);
  return { ...t, writes: security.calls.filter((call) => call.args[0] === "-i").length, items: [...security.items.keys()] };
}

/** Every login source after the mail and the RUT, declined, the SEC's e-mail and Buda. */
const NO_TO_ALL_SITES = ["", "", "", "", "", "", "", "", "", "n", "n"];

describe("npm run setup", () => {
  beforeEach(freshFolder);

  it("closed half-way: what was not asked is off, not on, and shows as not set up on the next run", async () => {
    const answers = ["", "me@example.com", "", "abcd efgh ijkl mnop", "", "123456785", "y", "bank clave"];
    const closing: Terminal = {
      say: () => undefined,
      ask: async () => {
        const answer = answers.shift();
        if (answer === undefined) throw new TerminalClosedError("the terminal was closed");
        return answer;
      },
      askSecret: async () => answers.shift() ?? "",
    };
    const k = fakeKeychain();
    await expect(runSetupWizard({ terminal: closing, keychain: k.keychain, checks: fakeChecks().checks, fintualSignIn: fakeFintual().signIn, installLiderReader: () => undefined, prerequisites: () => [], platform: "darwin" })).rejects.toThrow(TerminalClosedError);
    expect(loadSetupConfig()?.sources).toEqual({ mail: { enabled: true }, santander: { enabled: true } });
    expect(sourceSwitchedOff("santander")).toBeNull();
    expect(sourceSwitchedOff("lider")).toMatch(/not set up yet/);
    expect(sourceSwitchedOff("afc")).toMatch(/not set up yet/);
    const again = await run([""], { keychain: k });
    expect(again.text()).toMatch(/Lider BCI card: not set up yet/);
    expect(again.text()).toMatch(/Banco Santander: on/);
  });

  it("stops before asking anything where there is no Keychain", async () => {
    const r = await run([], { platform: "linux" });
    expect(r.outcome).toBe("unsupported");
    expect(r.questions).toEqual([]);
    expect(r.text()).toMatch(/Mac only/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("stops before asking anything where a tool is missing", async () => {
    const r = await run([], { prerequisites: () => ["a tool is missing. Fix: install it"] });
    expect(r.outcome).toBe("missing");
    expect(r.questions).toEqual([]);
    expect(r.text()).toContain("  - a tool is missing. Fix: install it");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("first run: one Gmail inbox, the RUT once, Santander on, the rest skipped", async () => {
    const r = await run([
      "", // read mail: yes
      "me@example.com",
      "", // Gmail
      "abcd\u00a0efgh ijkl mnop",
      "", // no other inbox
      "12.345.678-9", // a typo: the verifier does not hold
      "123456785",
      "y", // Santander
      "bank clave",
      "", // Lider: no
      "n", // Fintual
      "", // Racional
      "", // AFP UNO
      "", // AFC
      "", // Buk
      "", // a mortgage: no
      "", // Banco Central
      "y", // the SEC's records
      "", // with the inbox's address
      "", // Buda: no
    ]);
    expect(r.outcome).toBe("done");
    expect(loadSetupConfig()).toEqual({
      version: 1,
      rut: RUT,
      sources: {
        mail: { enabled: true },
        santander: { enabled: true },
        lider: { enabled: false },
        fintual: { enabled: false },
        racional: { enabled: false },
        "afp-uno": { enabled: false },
        afc: { enabled: false },
        buk: { enabled: false },
        metlife: { enabled: false },
        buda: { enabled: false },
      },
      mortgage: { lender: "none" },
      backups: { enabled: false },
      sec: { contact_email: "me@example.com" },
    });
    expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "me@example.com", provider: "gmail" }] });
    // Google prints the app password in groups: the spaces are not part of it.
    expect(Object.fromEntries(r.items)).toEqual({ "nw-tracker-gmail/me@example.com": "abcdefghijklmnop", [`nw-tracker-santander/${RUT}`]: "bank clave" });
    expect(r.checked.map((i) => [i.address, i.host])).toEqual([["me@example.com", "imap.gmail.com"]]);
    // The RUT is written wherever a reader derives a PDF password or a sign-in from it, sources left off included.
    for (const file of ["santander", "lider", "afp-uno", "afc", "buk"]) {
      expect(readJson(`${file}-fetch.json`), file).toEqual({ rut: RUT, keychain_service: `nw-tracker-${file}` });
    }
    expect(exists("racional-fetch.json")).toBe(false);
    // No mortgage: no lender file, so the runner leaves the receipts step out.
    expect(exists("metlife-fetch.json")).toBe(false);
    expect(await lenderSkips()).toEqual(["no mortgage on this install (npm run setup)"]);
    expect(r.text()).toMatch(/10\. Mortgage: none$/m);
    expect(r.text()).not.toMatch(/MetLife \(mortgage\)|«|»/);
    // The person is told that nothing ran, and what to type next.
    expect(r.text()).toMatch(/Nothing has been imported yet/);
    expect(r.text()).toMatch(/Next, start it: npm start$/m);
    expect(r.text()).toMatch(/ask for the "certificado de transacciones" in its app/);
    expect(r.text()).not.toMatch(/dev:server|dev:client/);
    expect(r.text()).toMatch(/not a valid RUT/);
    expect(r.text()).toMatch(/app password/);
    expect(r.text()).not.toMatch(/abcd|mnop|bank clave/);
    // No secret in any file.
    for (const name of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, name), "utf8"), name).not.toMatch(/abcd|bank clave/);
  });

  it("explains Proton's Bridge, and a check that fails can be tried again without typing the password again", async () => {
    const checks = fakeChecks([{ ok: false, kind: "connection", message: "connect ECONNREFUSED 127.0.0.1:1143" }]);
    const r = await run(["y", "me@proton.me", "bridge password", "t", "", RUT, ...NO_TO_ALL_SITES], { checks });
    // A Proton address says its own service.
    expect(r.questions.filter((q) => /Which service/.test(q))).toEqual([]);
    expect(r.text()).toMatch(/PAID Proton plan/);
    expect(r.text()).toMatch(/NOT the password of your Proton account/);
    expect(r.text()).toMatch(/Bridge did not answer/);
    expect(r.checked).toHaveLength(2);
    expect(r.checked[0]).toMatchObject({ provider: "proton", host: "127.0.0.1", port: 1143, keychain_service: "nw-tracker-proton" });
    expect(r.stored).toEqual(["nw-tracker-proton/me@proton.me"]);
    expect(r.items.get("nw-tracker-proton/me@proton.me")).toBe("bridge password");
    expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "me@proton.me", provider: "proton" }] });
    expect(r.text()).toMatch(/kept in a Gmail inbox/);
  });

  it("a refused password is typed again; an inbox given up leaves mail off", async () => {
    const refused: MailCheckResult = { ok: false, kind: "auth", message: "Invalid credentials" };
    const r = await run(["", "not-an-address", "me@example.com", "g", "first-secret", "p", "second-secret", "d", "n", RUT, ...NO_TO_ALL_SITES], { checks: fakeChecks([refused, refused]) });
    expect(r.text()).toMatch(/does not look like an e-mail/);
    expect(r.text()).toMatch(/Gmail refused the password/);
    // No password was stored before: there is none to keep.
    expect(r.questions.filter((q) => /keep the old password/.test(q))).toEqual([]);
    expect(r.stored).toEqual([]);
    expect(r.items.size).toBe(0);
    expect(r.passwords).toEqual(["first-secret", "second-secret"]);
    expect(loadSetupConfig()?.sources.mail).toEqual({ enabled: false });
    expect(exists("email-fetch.json")).toBe(false);
    expect(r.text()).not.toMatch(/(first|second)-secret/);
  });

  it("asks which service an address is only where its domain does not say", async () => {
    for (const address of ["me@gmail.com", "Me@GoogleMail.com", "me@protonmail.com", "me@pm.me"]) {
      freshFolder();
      const r = await run(["y", address, "secret", "", RUT, ...NO_TO_ALL_SITES]);
      expect(r.questions.filter((q) => /Which service/.test(q)), address).toEqual([]);
      expect(r.checked[0]?.provider, address).toBe(/gmail|googlemail/i.test(address) ? "gmail" : "proton");
    }
    freshFolder();
    const own = await run(["y", "me@my-own-domain.example", "p", "secret", "", RUT, ...NO_TO_ALL_SITES]);
    expect(own.checked[0]?.provider).toBe("proton");
  });

  it("takes a RUT with or without dots and stores it without", async () => {
    for (const typed of ["12.345.678-5", "12345678-5", "123456785"]) {
      freshFolder();
      const r = await run(["n", typed, ...NO_TO_ALL_SITES]);
      expect(r.questions).toContain("Your RUT, with its verifier digit (like 12345678-5): ");
      expect(loadSetupConfig()?.rut, typed).toBe(RUT);
      expect(readJson("santander-fetch.json"), typed).toMatchObject({ rut: RUT });
    }
  });

  it("asks for the mail before Fintual, whose code is read from it", async () => {
    const r = await run(["n", RUT, ...NO_TO_ALL_SITES]);
    const at = (question: RegExp) => r.questions.findIndex((q) => question.test(q));
    expect(at(/read your mail/)).toBeGreaterThanOrEqual(0);
    expect(at(/read your mail/)).toBeLessThan(at(/use Fintual/));
  });

  it("mail can be skipped whole", async () => {
    const r = await run(["n", RUT, ...NO_TO_ALL_SITES]);
    expect(loadSetupConfig()?.sources.mail).toEqual({ enabled: false });
    expect(r.checked).toEqual([]);
    expect(r.stored).toEqual([]);
  });

  describe("run again", () => {
    beforeEach(() => {
      saveSetupConfig({ version: 1, rut: RUT, sources: { mail: { enabled: true }, santander: { enabled: true }, racional: { enabled: false } } });
      fs.writeFileSync(path.join(dir, "email-fetch.json"), JSON.stringify({ inboxes: [{ address: "me@example.com" }] }));
      // Written by hand before the wizard: another spelling of the RUT, and a key the wizard does not know.
      fs.writeFileSync(path.join(dir, "santander-fetch.json"), JSON.stringify({ rut: "12.345.678-5", kept_by_hand: "0001" }));
    });
    const stored = () => fakeKeychain({ "nw-tracker-gmail/me@example.com": "stored-mail-secret", "nw-tracker-santander/12.345.678-5": "stored-bank-secret" });

    it("shows what is set without a secret, and Enter changes nothing", async () => {
      const before = fs.readFileSync(path.join(dir, "santander-fetch.json"), "utf8");
      const r = await run([""], { keychain: stored() });
      expect(r.questions).toHaveLength(1);
      expect(r.text()).toMatch(/Mail inboxes: on: me@example\.com \(Gmail, password stored\)/);
      expect(r.text()).toMatch(/Banco Santander: on: 12345678-5, password stored/);
      expect(r.text()).toMatch(/Racional: sign-in off/);
      expect(r.text()).toMatch(/Lider BCI card: not set up yet/);
      expect(r.text()).not.toMatch(/stored-(mail|bank)-secret/);
      expect(r.stored).toEqual([]);
      expect(fs.readFileSync(path.join(dir, "santander-fetch.json"), "utf8")).toBe(before);
    });

    it("changes one source and asks about no other", async () => {
      const r = await run(["x", "6", "y", "me@example.com", "racional pass", ""], { keychain: stored() });
      expect(r.text()).toMatch(/Please type a number from 1 to 14/);
      expect(r.questions.filter((q) => /Should the tracker/.test(q))).toEqual(["Should the tracker sign in to Racional? [y/N] "]);
      expect(loadSetupConfig()?.sources).toEqual({ mail: { enabled: true }, santander: { enabled: true }, racional: { enabled: true } });
      expect(readJson("racional-fetch.json")).toEqual({ email: "me@example.com", keychain_service: "nw-tracker-racional" });
      expect(r.stored).toEqual(["nw-tracker-racional/me@example.com"]);
    });

    it("keeps a stored password unless the person says no to keeping it, and a file's own keys and RUT spelling", async () => {
      const r = await run(["3", "", "", "2", "", "3", "y", "n", "new clave", ""], { keychain: stored() });
      // The question says whose password it is; Enter keeps it.
      expect(r.questions).toContain("A password for Banco Santander (12345678-5) is already stored in the Keychain. Keep it? [Y/n] ");
      // Santander kept (Enter, Enter), the same RUT typed again, then Santander's password replaced.
      expect(r.stored).toEqual(["nw-tracker-santander/12.345.678-5"]);
      expect(r.items.get("nw-tracker-santander/12.345.678-5")).toBe("new clave");
      expect(readJson("santander-fetch.json")).toEqual({ rut: "12.345.678-5", kept_by_hand: "0001" });
      expect(readJson("lider-fetch.json")).toEqual({ rut: RUT, keychain_service: "nw-tracker-lider" });
    });

    it("switching Lider on tells the one command of its first sign-in; leaving it off does not", async () => {
      const command = /fetch:lider-bci -w nw-tracker-ingest -- --hand-check/;
      expect((await run(["4", "n", ""], { keychain: stored() })).text()).not.toMatch(command);
      expect((await run(["4", "y", "lider clave", ""], { keychain: stored() })).text()).toMatch(command);
    });

    it("switching Lider on installs its reader; one that fails is said, and the source stays on", async () => {
      const off = await run(["4", "n", ""], { keychain: stored() });
      expect(off.readerInstalls).toBe(0);
      expect(off.text()).toMatch(/downloads Python packages and a browser/);
      expect((await run(["4", "y", "lider clave", ""], { keychain: stored() })).readerInstalls).toBe(1);
      const failed = await run(["4", "y", "lider clave", ""], { keychain: stored(), readerFails: "uv is not installed (brew install uv)" });
      expect(failed.text()).toMatch(/brew install uv[\s\S]*npm run build:lider-reader -w nw-tracker-ingest/);
      expect(loadSetupConfig()?.sources.lider).toEqual({ enabled: true });
    });

    it("Buk asks the employer's address, stores its origin, and Enter keeps it the next time", async () => {
      fs.writeFileSync(path.join(dir, "buk-fetch.json"), JSON.stringify({ rut: RUT, kept_by_hand: "0001" }));
      const first = await run(["9", "y", "http://example.buk.cl", "https://example.test", "https://example.buk.cl/users/sign_in", "me@work.example", "buk pass", ""], { keychain: stored() });
      expect(first.text().match(/That is not an employer's Buk address/g)).toHaveLength(2);
      const file = { rut: RUT, kept_by_hand: "0001", site: "https://example.buk.cl", email: "me@work.example", keychain_service: "nw-tracker-buk" };
      expect(readJson("buk-fetch.json")).toEqual(file);
      expect(loadSetupConfig()?.sources.buk).toEqual({ enabled: true });
      expect(first.text()).toMatch(/9\. Buk \(payslips\): on: me@work\.example, password stored$/m);
      const kept = await run(["9", "", "", "", "", ""], { keychain: first });
      expect(kept.questions).toContain("Your employer's Buk address, copied from the browser [https://example.buk.cl]: ");
      expect(readJson("buk-fetch.json")).toEqual(file);
    });

    it("Buk switched on before its address was asked shows it missing", async () => {
      saveSetupConfig({ version: 1, rut: RUT, sources: { buk: { enabled: true } } });
      fs.writeFileSync(path.join(dir, "buk-fetch.json"), JSON.stringify({ rut: RUT, email: "me@work.example" }));
      expect((await run([""], { keychain: stored() })).text()).toMatch(/9\. Buk \(payslips\): on, but its ADDRESS IS MISSING/);
    });

    it("a mortgage with a lender that is read: its portal, and no question about how the cuota is paid", async () => {
      const r = await run(["3", "n", "1", "", "k", "", "10", "y", "1", "y", "metlife clave", ""], { keychain: stored() });
      expect(r.questions).toContain("Which lender is it with?\n  [1] MetLife  [o] another lender  (Enter = o) ");
      expect(loadSetupConfig()?.mortgage).toEqual({ lender: "metlife" });
      expect(r.questions.filter((q) => /Last 4 digits|How is/.test(q))).toEqual([]);
      expect(await lenderSkips()).toEqual([]);
      expect(r.text()).toMatch(/10\. Mortgage: MetLife; its portal: on: 12345678-5, password stored$/m);
      expect(r.text()).toMatch(/Banco Santander: the tracker will not sign in there\. What it mails you is still read with your mail\./);
      expect(loadSetupConfig()?.sources).toMatchObject({ mail: { enabled: true }, santander: { enabled: false }, metlife: { enabled: true } });
      expect(readJson("metlife-fetch.json")).toEqual({ rut: RUT, keychain_service: "nw-tracker-metlife" });
      expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "me@example.com", provider: "gmail" }] });
      // The inbox was kept as it was: not checked, its password not asked.
      expect(r.checked).toEqual([]);
      expect(r.stored).toEqual([`nw-tracker-metlife/${RUT}`]);
    });

    it("the mortgage on file is the default the next time: Enter keeps the lender and its portal", async () => {
      const first = await run(["10", "y", "1", "y", "metlife clave", ""], { keychain: stored() });
      const kept = await run(["10", "", "", "", "", ""], { keychain: first });
      expect(loadSetupConfig()).toMatchObject({ mortgage: { lender: "metlife" }, sources: { metlife: { enabled: true } } });
      expect(kept.stored).toEqual([]);
    });

    it("a mortgage at another lender: nothing of a lender is written, its source is off, and the app's steps are told", async () => {
      // Enter at the list takes "another lender" where nothing was answered before.
      const r = await run(["10", "y", "", ""], { keychain: stored() });
      expect(loadSetupConfig()).toMatchObject({ mortgage: { lender: "other" }, sources: { metlife: { enabled: false } } });
      expect(exists("metlife-fetch.json")).toBe(false);
      expect(r.questions.filter((q) => /sign in to|Last 4 digits|How is/.test(q))).toEqual([]);
      expect(r.text()).toMatch(/Control panel > Accounts > "New property" adds the property and its loan/);
      expect(r.text()).toMatch(/declare how the payment shows at the bank/);
      expect(r.text()).toMatch(/10\. Mortgage: at another lender, kept by hand in the app$/m);
      expect(await lenderSkips()).toEqual(["the mortgage is not with MetLife: its payments are kept by hand in the app (npm run setup)"]);
      // Coming from MetLife: its portal goes off, and a file with a key of the person's stays.
      fs.writeFileSync(path.join(dir, "metlife-fetch.json"), JSON.stringify({ rut: RUT, kept_by_hand: "0001" }));
      await run(["10", "y", "1", "y", "metlife clave", ""], { keychain: stored() });
      await run(["10", "", "o", ""], { keychain: stored() });
      expect(loadSetupConfig()?.mortgage).toEqual({ lender: "other" });
      expect(loadSetupConfig()?.sources.metlife).toEqual({ enabled: false });
      expect(readJson("metlife-fetch.json")).toMatchObject({ kept_by_hand: "0001" });
      expect((await lenderSkips()).length).toBeGreaterThan(0);
    });

    it("a file written before the mortgage key gets it at the next save, with every answer kept", async () => {
      const old = { version: 1 as const, rut: RUT, sources: { mail: { enabled: true }, santander: { enabled: true }, metlife: { enabled: false } }, fintual: { email: "me@example.com" } };
      fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify(old));
      fs.writeFileSync(path.join(dir, "metlife-fetch.json"), JSON.stringify({ rut: RUT, paid_with_card_last4: "1234" }));
      const r = await run([""], { keychain: stored() });
      expect(readJson("setup.json")).toEqual({ ...old, mortgage: { lender: "metlife" }, backups: { enabled: false } });
      expect(r.text()).toMatch(/10\. Mortgage: MetLife; its portal: sign-in off$/m);
      expect(await lenderSkips()).toEqual([]);
    });

    it("the stored RUT shows without dots, whatever its spelling on file", async () => {
      saveSetupConfig({ version: 1, rut: "12.345.678-5", sources: {} });
      const r = await run([""], { keychain: stored() });
      expect(r.text()).toMatch(/2\. Your RUT: 12345678-5$/m);
      expect(r.text()).not.toMatch(/12\.345/);
    });

    it("with no answer stored, a card on the lender's file is the default: Enter keeps its mails read", async () => {
      // Set up by hand: no setup.json, and the lender's file names the card.
      fs.rmSync(path.join(dir, "setup.json"));
      fs.writeFileSync(path.join(dir, "metlife-fetch.json"), JSON.stringify({ rut: RUT, paid_with_card_last4: "1234" }));
      // Every step in turn: mail off, the RUT, then Enter for all the rest.
      const r = await run(["n", RUT, ...Array<string>(12).fill(""), "n", "n"], { keychain: stored() });
      expect(loadSetupConfig()?.mortgage).toEqual({ lender: "metlife" });
      expect(await lenderSkips()).toEqual([]);
      expect(r.text()).toMatch(/Nothing is read from MetLife here/);
    });

    it("says what of MetLife is read, and that it waits for the loan", async () => {
      const mails = await run(["10", "y", "1", "n", ""], { keychain: stored() });
      expect(mails.text()).toMatch(/is kept, and the app says when it is waiting for the loan/);
      expect(mails.text()).toMatch(/Without the portal, a payment's detail .* is entered by hand/);
      const portal = await run(["10", "", "", "y", "metlife clave", ""], { keychain: stored() });
      expect(portal.text()).toMatch(/The portal states only the last payments/);
      expect(portal.text()).not.toMatch(/Nothing is read from MetLife here/);
    });

    it("MetLife: a no writes no lender file, and a changed RUT reaches one that is there", async () => {
      await run(["10", "n", ""], { keychain: stored() });
      expect(exists("metlife-fetch.json")).toBe(false);
      await run(["2", "", ""], { keychain: stored() });
      expect(exists("metlife-fetch.json")).toBe(false);
      fs.writeFileSync(path.join(dir, "metlife-fetch.json"), JSON.stringify({ rut: RUT, paid_with_card_last4: "1234" }));
      await run(["2", "11.111.111-1", ""], { keychain: stored() });
      expect(readJson("metlife-fetch.json")).toMatchObject({ rut: "11111111-1", paid_with_card_last4: "1234" });
    });

    it("no mortgage removes a lender's file that holds only the RUT; its mails are skipped by the answer, not by the file", async () => {
      fs.writeFileSync(path.join(dir, "metlife-fetch.json"), JSON.stringify({ rut: RUT, keychain_service: "nw-tracker-metlife" }));
      // The question was never answered: what it mails is read.
      expect(await lenderSkips()).toEqual([]);
      await run(["10", "n", ""], { keychain: stored() });
      expect(exists("metlife-fetch.json")).toBe(false);
      expect(loadSetupConfig()).toMatchObject({ mortgage: { lender: "none" }, sources: { metlife: { enabled: false } } });
      expect(await lenderSkips()).toEqual(["no mortgage on this install (npm run setup)"]);
    });

    it("an installation set up by hand, with no setup.json, reads the lender's mails", async () => {
      fs.rmSync(path.join(dir, "setup.json"));
      expect(await lenderSkips()).toEqual([]);
    });

    it("a mistyped mail password leaves the stored one as it was", async () => {
      const refused: MailCheckResult = { ok: false, kind: "auth", message: "Invalid credentials" };
      const r = await run(["1", "", "p", "typo-one", "d", "me@example.com", "", "n", "typo-two", "d", "n", ""], { keychain: stored(), checks: fakeChecks([refused, refused]) });
      expect(r.passwords).toEqual(["typo-one", "typo-two"]);
      expect(r.stored).toEqual([]);
      expect(r.items.get("nw-tracker-gmail/me@example.com")).toBe("stored-mail-secret");
    });

    it("after a failed check, the password stored before can be kept: nothing is written and the inbox stays", async () => {
      const refused: MailCheckResult = { ok: false, kind: "auth", message: "Invalid credentials" };
      const r = await run(["1", "", "p", "typo", "o", "", ""], { keychain: stored(), checks: fakeChecks([refused]) });
      expect(r.questions).toContainEqual(expect.stringContaining("[o] keep the old password, the one stored before"));
      expect(r.text()).toMatch(/the password stored before is still the one in the Keychain/);
      expect(r.stored).toEqual([]);
      expect(r.items.get("nw-tracker-gmail/me@example.com")).toBe("stored-mail-secret");
      expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "me@example.com", provider: "gmail" }] });
      expect(loadSetupConfig()?.sources.mail).toEqual({ enabled: true });
    });

    it("a password is stored once, after the check passes", async () => {
      const r = await run(["1", "", "p", "new-secret", "", ""], { keychain: stored() });
      expect(r.passwords).toEqual(["new-secret"]);
      expect(r.stored).toEqual(["nw-tracker-gmail/me@example.com"]);
      expect(r.items.get("nw-tracker-gmail/me@example.com")).toBe("new-secret");
    });

    it("a refused password is stored only when the person says to keep it unchecked", async () => {
      const refused: MailCheckResult = { ok: false, kind: "auth", message: "Invalid credentials" };
      const r = await run(["1", "", "p", "unchecked", "k", "", ""], { keychain: stored(), checks: fakeChecks([refused]) });
      expect(r.text()).toMatch(/store it anyway/);
      expect(r.stored).toEqual(["nw-tracker-gmail/me@example.com"]);
      expect(r.items.get("nw-tracker-gmail/me@example.com")).toBe("unchecked");
    });

    it("recognises an item under another capital and never writes a second one", async () => {
      fs.writeFileSync(path.join(dir, "santander-fetch.json"), JSON.stringify({ rut: "12.345.670-K" }));
      const bank = fakeSecurity({ items: { "nw-tracker-santander/12.345.670-k": "bank" } });
      const kept = await runOnKeychain(["3", "y", "", ""], bank);
      expect(kept.text()).toMatch(/password stored/);
      expect(kept.writes).toBe(0);
      // The file takes the item's spelling: the Python fetcher asks letter for letter.
      expect(readJson("santander-fetch.json")).toMatchObject({ rut: "12.345.670-k" });
      expect((await runOnKeychain(["3", "", "n", "new clave", ""], bank)).items).toEqual(["nw-tracker-santander/12.345.670-k"]);

      const racional = fakeSecurity({ items: { "nw-tracker-racional/Me@Example.com": "app" } });
      const app = await runOnKeychain(["6", "y", "me@example.com", "", ""], racional);
      expect(app.writes).toBe(0);
      expect(readJson("racional-fetch.json")).toMatchObject({ email: "Me@Example.com" });

      const mail = fakeSecurity({ items: { "nw-tracker-gmail/Other@Example.com": "mail" } });
      fs.rmSync(path.join(dir, "email-fetch.json"));
      const inbox = await runOnKeychain(["1", "", "other@example.com", "", "n", "fresh", "", ""], mail);
      expect(inbox.items).toEqual(["nw-tracker-gmail/Other@Example.com"]);
      expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "Other@Example.com", provider: "gmail" }] });
    });

    describe("a new installation whose Keychain already holds the inbox's password", () => {
      beforeEach(freshFolder);
      const refused: MailCheckResult = { ok: false, kind: "auth", message: "Invalid credentials" };

      it("Enter keeps it: the mailbox is opened with the stored one, nothing is typed or written", async () => {
        const r = await run(["", "me@example.com", "g", "", "", RUT, ...NO_TO_ALL_SITES], { keychain: stored() });
        expect(r.questions).toContain("A password for Gmail (me@example.com) is already stored in the Keychain. Keep it? [Y/n] ");
        expect(r.questions.filter((q) => /app password/.test(q))).toEqual([]);
        expect(r.text()).not.toMatch(/2-Step Verification/);
        expect(r.passwords).toEqual([null]);
        expect(r.stored).toEqual([]);
        expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "me@example.com", provider: "gmail" }] });
      });

      it("one that no longer opens the mailbox can be typed again, or kept unchecked", async () => {
        const typed = await run(["", "me@example.com", "g", "", "p", "new-secret", "", RUT, ...NO_TO_ALL_SITES], { keychain: stored(), checks: fakeChecks([refused]) });
        expect(typed.passwords).toEqual([null, "new-secret"]);
        expect(typed.text()).toMatch(/2-Step Verification/);
        expect(typed.items.get("nw-tracker-gmail/me@example.com")).toBe("new-secret");
        freshFolder();
        const kept = await run(["", "me@example.com", "g", "", "o", "", RUT, ...NO_TO_ALL_SITES], { keychain: stored(), checks: fakeChecks([refused]) });
        expect(kept.questions.filter((q) => /store it anyway/.test(q))).toEqual([]);
        expect(kept.stored).toEqual([]);
        expect(loadSetupConfig()?.sources.mail).toEqual({ enabled: true });
      });
    });

    it("writes a new e-mail account in lower case", async () => {
      const security = fakeSecurity();
      const r = await runOnKeychain(["6", "y", "New@Example.com", "app pass", ""], security);
      expect(r.items).toEqual(["nw-tracker-racional/new@example.com"]);
      expect(readJson("racional-fetch.json")).toMatchObject({ email: "new@example.com" });
    });

    it("Fintual: a change of capitals only removes nothing", async () => {
      const security = fakeSecurity({ items: { "nw-tracker-fintual/Me@Example.com": "pass" } });
      saveSetupConfig({ version: 1, sources: {}, fintual: { email: "Me@Example.com" } });
      const r = await runOnKeychain(["5", "y", "me@example.com", "", "n", ""], security);
      expect(r.items).toEqual(["nw-tracker-fintual/Me@Example.com"]);
      expect(r.writes).toBe(0);
    });

    it("AFC: asks which of its two sign-ins is used, and keeps that one's password and the choice", async () => {
      const own = await run(["8", "y", "", "afc clave", ""], { keychain: stored() });
      expect(readJson("afc-fetch.json")).toEqual({ rut: RUT, login: "afc", keychain_service: "nw-tracker-afc" });
      expect(own.stored).toEqual([`nw-tracker-afc/${RUT}`]);
      const r = await run(["8", "y", "c", "clave unica", ""], { keychain: own });
      expect(readJson("afc-fetch.json")).toEqual({ rut: RUT, login: "clave_unica", keychain_service: "nw-tracker-afc" });
      expect(afcLoginMethod()).toBe("clave_unica");
      expect(r.items.get(`nw-tracker-clave-unica/${RUT}`)).toBe("clave unica");
      expect(r.text()).toMatch(/AFC \(unemployment fund\): on: 12345678-5 with ClaveÚnica, password stored/);
      // The answer on file is the default the next time.
      const kept = await run(["8", "y", "", "", ""], { keychain: r });
      expect(kept.stored).toEqual([]);
      expect(afcLoginMethod()).toBe("clave_unica");
    });

    it("MetLife: its mails are read with the portal's sign-in left off", async () => {
      const r = await run(["10", "y", "1", "n", ""], { keychain: stored() });
      expect(loadSetupConfig()?.sources).toMatchObject({ metlife: { enabled: false } });
      expect(exists("metlife-fetch.json")).toBe(false);
      expect(await lenderSkips()).toEqual([]);
      expect(r.text()).toMatch(/payment receipts and prepayment simulations it mails are read/);
      expect(r.stored).toEqual([]);
      // No mortgage there: nothing more is asked.
      const none = await run(["10", "n", ""], { keychain: stored() });
      expect(none.questions.filter((q) => /sign in to MetLife/.test(q))).toEqual([]);
    });

    it("Banco Central is optional: a no asks nothing, a yes keeps the e-mail and stores the password", async () => {
      const no = await run(["11", "", ""], { keychain: stored() });
      expect(no.stored).toEqual([]);
      expect(loadSetupConfig()?.bcentral).toBeUndefined();
      const yes = await run(["11", "y", "Me@Example.com", "bde pass", ""], { keychain: stored() });
      expect(loadSetupConfig()?.bcentral).toEqual({ email: "me@example.com" });
      expect(yes.items.get("nw-tracker-bcentral/me@example.com")).toBe("bde pass");
      expect(yes.text()).toMatch(/Banco Central: on: me@example\.com, password stored/);
      expect(yes.text()).not.toMatch(/bde pass/);
      for (const name of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, name), "utf8"), name).not.toMatch(/bde pass/);
      // Kept by default; a no afterwards writes and removes nothing.
      const kept = await run(["11", "", "", "", ""], { keychain: yes });
      expect(kept.stored).toEqual([]);
      const declined = await run(["11", "n", ""], { keychain: yes });
      expect(declined.items.get("nw-tracker-bcentral/me@example.com")).toBe("bde pass");
    });

    it("Buda: the key and its secret are two hidden texts, kept by default, and a new key asks for its own secret", async () => {
      const KEY = "nw-tracker-buda/api-key";
      const SECRET = "nw-tracker-buda/api-secret";
      const no = await run(["14", "", ""], { keychain: stored() });
      expect(no.stored).toEqual([]);
      expect(loadSetupConfig()?.sources.buda).toEqual({ enabled: false });
      const yes = await run(["14", "y", " vt-key ", "vt-secret", ""], { keychain: stored() });
      expect([yes.items.get(KEY), yes.items.get(SECRET)]).toEqual(["vt-key", "vt-secret"]);
      expect(loadSetupConfig()?.sources.buda).toEqual({ enabled: true });
      expect(yes.text()).toMatch(/READ-ONLY key/);
      expect(yes.text()).toMatch(/Buda: on: API key and secret stored/);
      expect(yes.text()).not.toMatch(/vt-key|vt-secret/);
      for (const name of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, name), "utf8"), name).not.toMatch(/vt-key|vt-secret/);
      expect((await run(["14", "", "", "", ""], { keychain: yes })).stored).toEqual([]);
      const renewed = await run(["14", "", "n", "vt-key-2", "vt-secret-2", ""], { keychain: yes });
      expect([renewed.items.get(KEY), renewed.items.get(SECRET)]).toEqual(["vt-key-2", "vt-secret-2"]);
      const half = await run(["14", "", "", "n", "vt-secret-3", ""], { keychain: yes });
      expect(half.stored).toEqual([SECRET]);
    });

    it("Buda's key alone: two hidden texts, its switch, and no other setting touched", async () => {
      const buda = async (answers: string[], keychain = fakeKeychain(), platform: NodeJS.Platform = "darwin") => {
        const t = scripted(answers);
        return { outcome: await runBudaKeySetup({ terminal: t.terminal, keychain: keychain.keychain, platform }), text: t.text(), items: keychain.items, questions: t.questions };
      };
      const file = path.join(dir, "setup.json");
      // Keys and answers a load and a save would rewrite, Buda unanswered or answered no.
      for (const buda_ of [{}, { buda: { enabled: false } }]) {
        const before = { version: 1, sources: { santander: { enabled: true }, metlife: { enabled: true }, ...buda_ }, rut: RUT };
        fs.writeFileSync(file, JSON.stringify(before));
        const r = await buda([" vt-key ", "vt-secret"]);
        expect(r.questions).toHaveLength(2);
        expect(Object.fromEntries(r.items)).toEqual({ "nw-tracker-buda/api-key": "vt-key", "nw-tracker-buda/api-secret": "vt-secret" });
        expect(readJson("setup.json")).toEqual({ ...before, sources: { ...before.sources, buda: { enabled: true } } });
        expect(r.text).toMatch(/READ-ONLY key/);
        expect(r.text).not.toMatch(/vt-key|vt-secret/);
      }
      // A renewed pair replaces both.
      const again = fakeKeychain({ "nw-tracker-buda/api-key": "old", "nw-tracker-buda/api-secret": "old" });
      expect(Object.fromEntries((await buda(["k2", "s2"], again)).items)).toEqual({ "nw-tracker-buda/api-key": "k2", "nw-tracker-buda/api-secret": "s2" });
      // No file: every source is on already, and a file would switch the others off.
      fs.rmSync(file);
      expect((await buda(["k3", "s3"])).outcome).toBe("done");
      expect(fs.existsSync(file)).toBe(false);
      expect(sourceSwitchedOff("buda")).toBeNull();
      // A file nobody can read stops it before anything is asked.
      fs.writeFileSync(file, "{");
      const k = fakeKeychain();
      await expect(buda([], k)).rejects.toThrow();
      expect(k.items.size).toBe(0);
      expect(await buda([], k, "linux")).toMatchObject({ outcome: "unsupported" });
    });

    it("SEC contact: the e-mail typed is kept and offered again, and a no is kept as an answer", async () => {
      await run(["13", "y", "not-an-address", "sec@example.com", ""], { keychain: stored() });
      expect(loadSetupConfig()?.sec).toEqual({ contact_email: "sec@example.com" });
      const kept = await run(["13", "", "", ""], { keychain: stored() });
      expect(kept.text()).toMatch(/SEC contact e-mail: on: sec@example\.com/);
      expect(loadSetupConfig()?.sec).toEqual({ contact_email: "sec@example.com" });
      await run(["13", "n", ""], { keychain: stored() });
      expect(loadSetupConfig()?.sec).toEqual({ contact_email: null });
      // Enter keeps the no.
      const off = await run(["13", "", ""], { keychain: stored() });
      expect(off.text()).toMatch(/SEC contact e-mail: off/);
      expect(loadSetupConfig()?.sec).toEqual({ contact_email: null });
    });

    it("SEC contact and backups: with no saved answer Enter is a no, whatever the passphrase stored", async () => {
      // A first run: a file from before the backups question, with a passphrase stored, counts as a saved yes.
      for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true });
      const keychain = fakeKeychain({ "nw-tracker-db-backup/passphrase": "sealed" });
      const inbox = ["", "me@example.com", "", "abcd efgh ijkl mnop", ""];
      // Seven site sign-ins, the mortgage, Banco Central, then the two questions, and Buda.
      const enters = Array<string>(12).fill("");
      const r = await run([...inbox, RUT, ...enters], { keychain });
      expect(r.questions.slice(-3, -1).join(" ")).toMatch(/copies every night.*giving the SEC/s);
      expect(loadSetupConfig()?.sec).toEqual({ contact_email: null });
      expect(loadSetupConfig()?.backups).toEqual({ enabled: false });
    });

    it("SEC contact and backups: Enter keeps a saved yes, and the e-mail with it", async () => {
      const keychain = () => fakeKeychain({ "nw-tracker-db-backup/passphrase": "sealed" });
      await run(["13", "y", "sec@example.com", "12", "y", ""], { keychain: keychain() });
      await run(["13", "", "", "12", "", ""], { keychain: keychain() });
      expect(loadSetupConfig()?.sec).toEqual({ contact_email: "sec@example.com" });
      expect(loadSetupConfig()?.backups).toEqual({ enabled: true });
    });

    it("Backups: off and unasked with no passphrase, a question once one is stored, and the nightly leaves both copies out while off", async () => {
      const off = await run(["12", ""], { keychain: stored() });
      expect(off.questions.filter((q) => /copies every night/.test(q))).toEqual([]);
      expect(off.text()).toMatch(/Backups off this computer: off/);
      expect(loadSetupConfig()?.backups).toEqual({ enabled: false });
      const reason = "off-machine backups are not turned on (npm run setup, README «Backups»)";
      expect(await runSkips(/backups/)).toEqual([reason, reason]);

      const withPassphrase = () => fakeKeychain({ "nw-tracker-gmail/me@example.com": "m", "nw-tracker-santander/12.345.678-5": "b", "nw-tracker-db-backup/passphrase": "sealed" });
      const on = await run(["12", "y", ""], { keychain: withPassphrase() });
      expect(on.text()).toMatch(/Backups off this computer: on/);
      expect(on.stored).toEqual([]);
      expect(loadSetupConfig()?.backups).toEqual({ enabled: true });
      expect(await runSkips(/backups/)).toEqual([]);
      await run(["12", "n", ""], { keychain: withPassphrase() });
      expect(loadSetupConfig()?.backups).toEqual({ enabled: false });
    });

    it("Backups: turned on and their passphrase gone, it says so and only an answer turns them off", async () => {
      saveSetupConfig({ ...loadSetupConfig()!, backups: { enabled: true } });
      const kept = await run(["12", "", ""], { keychain: stored() });
      expect(kept.text()).toMatch(/Backups off this computer: on, but PASSPHRASE MISSING/);
      expect(kept.text()).toMatch(/their passphrase is not in the Keychain/);
      expect(kept.questions.filter((q) => /Keep them on\?/.test(q))).toHaveLength(1);
      expect(loadSetupConfig()?.backups).toEqual({ enabled: true });
      const off = await run(["12", "n", ""], { keychain: stored() });
      expect(off.text()).toMatch(/Backups are off\./);
      expect(loadSetupConfig()?.backups).toEqual({ enabled: false });
    });

    it("Backups: a file from before the question keeps the copies of an installation whose passphrase is stored, and no file makes them as always", async () => {
      const { backups: _unasked, ...before } = loadSetupConfig()!;
      saveSetupConfig(before);
      // Before the wizard runs again too: the copies of an installation that makes them must not end by themselves.
      expect(await runSkips(/backups/, true)).toEqual([]);
      expect(await runSkips(/backups/, false)).toHaveLength(2);
      await run([""], { keychain: fakeKeychain({ "nw-tracker-db-backup/passphrase": "sealed" }) });
      expect(loadSetupConfig()?.backups).toEqual({ enabled: true });
      fs.rmSync(path.join(dir, "setup.json"));
      expect(await runSkips(/backups/)).toEqual([]);
    });

    it("Fintual: keeps the e-mail and the password, signs in and never asks for a code", async () => {
      const r = await run(["5", "y", "me@example.com", "fintual pass", "", ""], { keychain: stored() });
      expect(loadSetupConfig()).toMatchObject({ fintual: { email: "me@example.com" }, sources: { fintual: { enabled: true } } });
      expect(r.items.get("nw-tracker-fintual/me@example.com")).toBe("fintual pass");
      expect(r.signIns).toEqual(["me@example.com"]);
      expect(r.questions.filter((q) => /code/i.test(q))).toEqual([]);
      expect(r.text()).toMatch(/reads the code Fintual mails you from your inbox/);
      expect(r.text()).not.toMatch(/is not one of the inboxes/);
      expect(r.text()).toMatch(/Signed in: the session is kept in the Keychain/);
      expect(r.text()).not.toMatch(/fintual pass/);
    });

    it("Fintual: without what the sign-in needs it says so, offers none and keeps the answers", async () => {
      freshFolder();
      fs.writeFileSync(path.join(dir, "email-fetch.json"), JSON.stringify({ inboxes: [{ address: "me@example.com" }] }));
      saveSetupConfig({ version: 1, sources: {} });
      const prerequisites: SetupDeps["prerequisites"] = (setup) => (setup?.sources.fintual?.enabled === true ? ["no browser. Fix: install one"] : []);
      const r = await run(["5", "y", "me@example.com", "fintual pass", ""], { keychain: stored(), prerequisites });
      expect(r.signIns).toEqual([]);
      expect(r.text()).toContain("no browser. Fix: install one");
      expect(r.text()).toMatch(/Before it can start:\n  - no browser/);
      expect(loadSetupConfig()?.sources).toMatchObject({ fintual: { enabled: true } });
    });

    it("Fintual: with mail off it says the code cannot be read, and offers no sign-in", async () => {
      await run(["1", "n", ""], { keychain: stored() });
      const r = await run(["5", "y", "me@example.com", "fintual pass", ""], { keychain: stored() });
      expect(r.text()).toMatch(/Mail is not set up here, so that code cannot be read and Fintual is not signed in to/);
      expect(r.questions.filter((q) => /Sign in to Fintual now/.test(q))).toEqual([]);
      expect(r.signIns).toEqual([]);
      expect(loadSetupConfig()?.sources).toMatchObject({ fintual: { enabled: true } });
    });

    it("Fintual: offers the sign-in where inboxes are on file and the mail question was never answered", async () => {
      freshFolder();
      fs.writeFileSync(path.join(dir, "email-fetch.json"), JSON.stringify({ inboxes: [{ address: "me@example.com" }] }));
      saveSetupConfig({ version: 1, sources: { fintual: { enabled: false } } });
      const r = await run(["5", "y", "me@example.com", "fintual pass", "", ""], { keychain: stored() });
      expect(r.signIns).toEqual(["me@example.com"]);
    });

    it("Fintual: says so when its e-mail is not an inbox the tracker reads", async () => {
      const r = await run(["5", "y", "other@example.com", "fintual pass", "", ""], { keychain: stored() });
      expect(r.text()).toMatch(/other@example\.com is not one of the inboxes the tracker reads/);
      expect(r.signIns).toEqual(["other@example.com"]);
    });

    it("Fintual: a sign-in that does not finish is explained, and tried again only when asked", async () => {
      const failed = fakeFintual({ failures: ["the sign-in form is still shown"] });
      const r = await run(["5", "y", "me@example.com", "fintual pass", "y", "n", ""], { keychain: stored(), fintual: failed });
      expect(r.text()).toMatch(/The sign-in did not finish: the sign-in form is still shown/);
      expect(r.text()).toMatch(/Do it later with: npm run fetch:fintual-session -w nw-tracker-ingest/);
      expect(r.signIns).toEqual([]);
      expect(loadSetupConfig()?.sources).toMatchObject({ fintual: { enabled: true } });
      const retried = await run(["5", "y", "", "", "y", "y", ""], { keychain: r, fintual: fakeFintual({ failures: ["once"] }) });
      expect(retried.signIns).toEqual(["me@example.com"]);
    });

    it("Fintual: Enter after a failed sign-in does not send the password again", async () => {
      const r = await run(["5", "y", "me@example.com", "fintual pass", "", "", ""], { keychain: stored(), fintual: fakeFintual({ failures: ["refused"] }) });
      expect(r.signIns).toEqual([]);
    });

    it("keeps a password with an ñ, and asks again for one with a control character pasted in", async () => {
      const r = await run(["5", "y", "me@example.com", "pasted\tpass", "contraseña", "n", ""], { keychain: stored() });
      expect(r.text()).toMatch(/This password cannot be stored/);
      expect(r.text()).not.toMatch(/contraseña|pasted/);
      expect(r.items.get("nw-tracker-fintual/me@example.com")).toBe("contraseña");
    });

    it("Fintual: a changed e-mail leaves one password item, the new address's", async () => {
      const first = await run(["5", "y", "old@example.com", "old pass", "n", ""], { keychain: stored() });
      const r = await run(["5", "y", "me@example.com", "new pass", "n", ""], { keychain: first });
      expect([...r.items.keys()].filter((k) => k.startsWith("nw-tracker-fintual/"))).toEqual(["nw-tracker-fintual/me@example.com"]);
    });
  });
});
