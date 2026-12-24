import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { MailInbox } from "../email/emailConfig.js";
import type { KeychainStore } from "../keychain.js";
import { loadSetupConfig, saveSetupConfig } from "./setupConfig.js";
import type { Terminal } from "./terminal.js";
import { runSetupWizard, type MailCheckResult } from "./wizard.js";

const RUT = "12.345.678-5";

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
    has: (service, account) => items.has(`${service}/${account}`),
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
  return {
    checked,
    checks: {
      mail: async (inbox: MailInbox): Promise<MailCheckResult> => {
        checked.push(inbox);
        return results.shift() ?? { ok: true };
      },
    },
  };
}

let dir: string;
const readJson = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
const exists = (name: string): boolean => fs.existsSync(path.join(dir, name));

async function run(answers: readonly string[], opts: { keychain?: ReturnType<typeof fakeKeychain>; checks?: ReturnType<typeof fakeChecks>; platform?: NodeJS.Platform } = {}) {
  const t = scripted(answers);
  const k = opts.keychain ?? fakeKeychain();
  const c = opts.checks ?? fakeChecks();
  const outcome = await runSetupWizard({ terminal: t.terminal, keychain: k.keychain, checks: c.checks, platform: opts.platform ?? "darwin" });
  expect(t.left(), "every scripted answer was asked for").toBe(0);
  return { outcome, ...t, ...k, ...c };
}

/** Every login source after the mail and the RUT, declined. */
const NO_TO_ALL_SITES = ["", "", "", "", "", "", "", ""];

describe("npm run setup", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-wizard-"));
    process.env.CFRASER_CSV_DIR = dir;
  });

  it("stops before asking anything where there is no Keychain", async () => {
    const r = await run([], { platform: "linux" });
    expect(r.outcome).toBe("unsupported");
    expect(r.questions).toEqual([]);
    expect(r.text()).toMatch(/Mac only/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("first run: one Gmail inbox, the RUT once, Santander on, the rest skipped", async () => {
    const r = await run([
      "", // read mail: yes
      "me@example.com",
      "", // Gmail
      "abcd efgh ijkl mnop",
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
      "", // MetLife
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
      },
    });
    expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "me@example.com", provider: "gmail" }] });
    // Google prints the app password in groups: the spaces are not part of it.
    expect(Object.fromEntries(r.items)).toEqual({ "nw-tracker-gmail/me@example.com": "abcdefghijklmnop", [`nw-tracker-santander/${RUT}`]: "bank clave" });
    expect(r.checked.map((i) => [i.address, i.host])).toEqual([["me@example.com", "imap.gmail.com"]]);
    // The RUT is written wherever a reader derives a PDF password or a sign-in from it, sources left off included.
    for (const file of ["santander", "lider", "afp-uno", "afc", "buk", "metlife"]) {
      expect(readJson(`${file}-fetch.json`), file).toEqual({ rut: RUT, keychain_service: `nw-tracker-${file}` });
    }
    expect(exists("racional-fetch.json")).toBe(false);
    expect(r.text()).toMatch(/not a valid RUT/);
    expect(r.text()).toMatch(/app password/);
    expect(r.text()).not.toMatch(/abcd|mnop|bank clave/);
    // No secret in any file.
    for (const name of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, name), "utf8"), name).not.toMatch(/abcd|bank clave/);
  });

  it("explains Proton's Bridge, and a check that fails can be tried again without typing the password again", async () => {
    const checks = fakeChecks([{ ok: false, kind: "connection", message: "connect ECONNREFUSED 127.0.0.1:1143" }]);
    const r = await run(["y", "me@proton.me", "", "bridge password", "t", "", RUT, ...NO_TO_ALL_SITES], { checks });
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
    expect(r.stored).toEqual(["nw-tracker-gmail/me@example.com", "nw-tracker-gmail/me@example.com"]);
    expect(loadSetupConfig()?.sources.mail).toEqual({ enabled: false });
    expect(exists("email-fetch.json")).toBe(false);
    expect(r.text()).not.toMatch(/(first|second)-secret/);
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
      fs.writeFileSync(path.join(dir, "santander-fetch.json"), JSON.stringify({ rut: "12345678-5", usd_checking_account_number: "0001" }));
    });
    const stored = () => fakeKeychain({ "nw-tracker-gmail/me@example.com": "stored-mail-secret", "nw-tracker-santander/12345678-5": "stored-bank-secret" });

    it("shows what is set without a secret, and Enter changes nothing", async () => {
      const before = fs.readFileSync(path.join(dir, "santander-fetch.json"), "utf8");
      const r = await run([""], { keychain: stored() });
      expect(r.questions).toHaveLength(1);
      expect(r.text()).toMatch(/Mail inboxes: on: me@example\.com \(Gmail, password stored\)/);
      expect(r.text()).toMatch(/Banco Santander: on: 12345678-5, password stored/);
      expect(r.text()).toMatch(/Racional: off/);
      expect(r.text()).toMatch(/Lider BCI card: not set up yet/);
      expect(r.text()).not.toMatch(/stored-(mail|bank)-secret/);
      expect(r.stored).toEqual([]);
      expect(fs.readFileSync(path.join(dir, "santander-fetch.json"), "utf8")).toBe(before);
    });

    it("changes one source and asks about no other", async () => {
      const r = await run(["x", "6", "y", "me@example.com", "racional pass", ""], { keychain: stored() });
      expect(r.text()).toMatch(/Please type a number from 1 to 10/);
      expect(r.questions.filter((q) => /Should the tracker/.test(q))).toEqual(["Should the tracker sign in to Racional? [y/N] "]);
      expect(loadSetupConfig()?.sources).toEqual({ mail: { enabled: true }, santander: { enabled: true }, racional: { enabled: true } });
      expect(readJson("racional-fetch.json")).toEqual({ email: "me@example.com", keychain_service: "nw-tracker-racional" });
      expect(r.stored).toEqual(["nw-tracker-racional/me@example.com"]);
    });

    it("keeps a stored password unless asked to replace it, and a file's own keys and RUT spelling", async () => {
      const r = await run(["3", "", "", "2", "", "3", "y", "y", "new clave", ""], { keychain: stored() });
      // Santander kept (Enter, Enter), the same RUT typed again, then Santander's password replaced.
      expect(r.stored).toEqual(["nw-tracker-santander/12345678-5"]);
      expect(r.items.get("nw-tracker-santander/12345678-5")).toBe("new clave");
      expect(readJson("santander-fetch.json")).toEqual({ rut: "12345678-5", usd_checking_account_number: "0001" });
      expect(readJson("lider-fetch.json")).toEqual({ rut: RUT, keychain_service: "nw-tracker-lider" });
    });

    it("switches a source off, keeps an inbox, and asks MetLife for the card", async () => {
      const r = await run(["3", "n", "1", "", "k", "", "10", "y", "12a4", "1234", "metlife clave", ""], { keychain: stored() });
      expect(loadSetupConfig()?.sources).toMatchObject({ mail: { enabled: true }, santander: { enabled: false }, metlife: { enabled: true } });
      expect(r.text()).toMatch(/Four digits/);
      expect(readJson("metlife-fetch.json")).toEqual({ rut: RUT, paid_with_card_last4: "1234", keychain_service: "nw-tracker-metlife" });
      expect(readJson("email-fetch.json")).toEqual({ inboxes: [{ address: "me@example.com", provider: "gmail" }] });
      // The inbox was kept as it was: not checked, its password not asked.
      expect(r.checked).toEqual([]);
      expect(r.stored).toEqual([`nw-tracker-metlife/${RUT}`]);
    });

    it("Fintual: keeps the e-mail and the password, and says the sign-in is not built", async () => {
      const r = await run(["5", "y", "me@example.com", "fintual pass", ""], { keychain: stored() });
      expect(loadSetupConfig()).toMatchObject({ fintual: { email: "me@example.com" }, sources: { fintual: { enabled: true } } });
      expect(r.items.get("nw-tracker-fintual/me@example.com")).toBe("fintual pass");
      expect(r.text()).toMatch(/NOT DONE YET/);
      expect(r.text()).not.toMatch(/fintual pass/);
    });
  });
});
