/**
 * The first-time setup wizard (`npm run setup`): asks which sources the person uses, one at a time,
 * writes each one's switch (`setupConfig.ts`) and the files its fetcher reads, and stores each
 * password in the Keychain. Run again, it shows what is set and changes one source without asking
 * for the others.
 *
 * Everything it touches outside `cfraser/` comes in through {@link SetupDeps} (the terminal, the
 * Keychain, the checks), so the whole flow runs in a test. It never prints a secret and writes none
 * to a file. It makes no test sign-in at a bank or a broker: those sites block a clave after a few
 * failures, so the only check is the mailbox's, which is a read.
 *
 * Its text is for the person installing, in English: it is terminal output, not app copy.
 */
import fs from "node:fs";
import { z } from "zod";
import { canonicalAccount, formatRut, normalizeRut, rutVerifierHolds } from "nw-tracker-contracts/formats/identifiers";
import { loadMailInboxes, mailInboxesConfigPath, mailInboxOf, mailProviderOf, saveMailInboxes, type MailInbox, type MailProvider } from "../email/emailConfig.js";
import { DB_BACKUP_KEYCHAIN_ACCOUNT, DB_BACKUP_KEYCHAIN_SERVICE } from "../backup/dbMailBackup.js";
import { BUDA_KEY_ACCOUNT, BUDA_KEYCHAIN_SERVICE, BUDA_SECRET_ACCOUNT } from "../buda/keychainItems.js";
import { resolveFintualCertificadoCsvPath } from "../fintual/certificado.js";
import { FINTUAL_KEYCHAIN_SERVICE } from "../fintual/session.js";
import { LIDER_HAND_CHECK_COMMAND } from "nw-tracker-contracts";
import { FINTUAL_SESSION_COMMAND } from "nw-tracker-contracts/fintualSession";
import { keychainSecretProblem } from "nw-tracker-contracts/formats/keychainSecret";
import type { KeychainStore } from "../keychain.js";
import { LIDER_READER_BUILD_COMMAND } from "../lider/readerEnv.js";
import { CLAVE_UNICA_KEYCHAIN_SERVICE } from "../claveUnica/login.js";
import { BUK_SITE_EXAMPLE, bukSiteOrigin } from "../buk/site.js";
import { afcLoginMethod, type AfcLoginMethod } from "../config.js";
import { AUTOMATIC_LENDERS, automaticLender, type AutomaticLenderId } from "../mortgageLenders.js";
import { fetchFileText, fetchKeychainService, readFetchFile, removeFetchFileWithoutOwnKeys, writeFetchFile, type FetchFileName } from "./fetchFiles.js";
import { loadSetupConfig, mortgageByCardOnFile, saveSetupConfig, switchSourceOn, type SetupConfig, type SourceId } from "./setupConfig.js";
import type { Terminal } from "./terminal.js";

/** Why a mailbox could not be opened: the password was refused, the server was not reached, or anything else. */
export type MailCheckResult = { ok: true } | { ok: false; kind: "auth" | "connection" | "other"; message: string };

/** The checks that change nothing where they look. Tests hand in fakes. */
export type SetupChecks = {
  /** Connect to the inbox with `password` (not stored yet; null: the one in the Keychain) and open the mailbox read-only. */
  mail(inbox: MailInbox, password: string | null): Promise<MailCheckResult>;
};

/**
 * Sign in to Fintual as `email` with the stored password and keep the session (`fetch:fintual-session`);
 * the one-time code is read from the inboxes. It rejects when the sign-in does not finish.
 */
export type FintualSignIn = (email: string) => Promise<void>;

/** What the wizard touches outside `cfraser/`. `installLiderReader` installs what reads Lider BCI's site where it is missing, and throws when that fails. `prerequisites` is what this machine lacks for the sources its argument switches on (`prerequisiteProblems`). */
export type SetupDeps = { terminal: Terminal; keychain: KeychainStore; checks: SetupChecks; fintualSignIn: FintualSignIn; installLiderReader: () => void; prerequisites: (setup: SetupConfig | null) => string[]; platform: NodeJS.Platform };

/**
 * The files that carry the RUT from the start: the PDF passwords and the sign-ins are derived from
 * the one a source's own file holds. A mortgage lender's is not among them: it is written only for
 * the lender the person has a mortgage with.
 */
const RUT_FILES: readonly FetchFileName[] = ["santander", "lider", "afp-uno", "afc", "buk"];

type Ctx = SetupDeps & { config: SetupConfig };

// -- Questions ----------------------------------------------------------------------------------

async function yesNo(t: Terminal, question: string, fallback: boolean): Promise<boolean> {
  for (;;) {
    const answer = (await t.ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
    if (answer === "") return fallback;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    t.say("Please answer y or n.");
  }
}

/** One of `options` by its letter; Enter takes `fallback`. */
async function choose<O extends Record<string, string>>(t: Terminal, question: string, options: O, fallback: keyof O & string): Promise<keyof O & string> {
  const letters = Object.keys(options) as (keyof O & string)[];
  const menu = letters.map((k) => `[${k}] ${options[k]}`).join("  ");
  for (;;) {
    const answer = (await t.ask(`${question}\n  ${menu}  (Enter = ${fallback}) `)).toLowerCase();
    if (answer === "") return fallback;
    const hit = letters.find((k) => k === answer);
    if (hit) return hit;
    t.say(`Please type one of: ${letters.join(", ")}.`);
  }
}

/** A line of text; Enter keeps `current` when there is one. `problem` says what is wrong with an answer, or null. */
async function askText(t: Terminal, question: string, current: string | null, problem: (value: string) => string | null): Promise<string> {
  for (;;) {
    const answer = await t.ask(`${question}${current ? ` [${current}]` : ""}: `);
    const value = answer === "" && current ? current : answer;
    if (value === "") {
      t.say("This one is needed.");
      continue;
    }
    const wrong = problem(value);
    if (wrong === null) return value;
    t.say(wrong);
  }
}

/** A typed secret the Keychain can keep. `clean` takes out what is not part of it, before it is judged. */
async function askSecret(t: Terminal, question: string, clean: (typed: string) => string = (typed) => typed): Promise<string> {
  for (;;) {
    const secret = clean(await t.askSecret(`${question} (nothing shows while you type): `));
    if (secret === "") {
      t.say("Nothing was typed.");
      continue;
    }
    const problem = keychainSecretProblem(secret);
    if (problem === null) return secret;
    t.say(`This password cannot be stored: ${problem}. Type it again.`);
  }
}

/** Whether the password already in the Keychain stays, asked wherever there is one. The account says whose it is. */
const keepStoredPassword = (t: Terminal, name: string, account: string): Promise<boolean> => keepStored(t, `A password for ${name} (${account})`);
const keepStored = (t: Terminal, what: string): Promise<boolean> => yesNo(t, `${what} is already stored in the Keychain. Keep it?`, true);

const emailProblem = (value: string): string | null => (z.email().safeParse(value).success ? null : "That does not look like an e-mail address.");

// -- State ----------------------------------------------------------------------------------------

function save(ctx: Ctx): void {
  saveSetupConfig(ctx.config);
}

function setSwitch(ctx: Ctx, source: SourceId, enabled: boolean): void {
  ctx.config.sources[source] = { enabled };
  save(ctx);
}

const switchOf = (ctx: Ctx, source: SourceId): boolean | undefined => ctx.config.sources[source]?.enabled;

const passwordState = (ctx: Ctx, service: string, account: string): string =>
  ctx.keychain.storedAccount(service, account) !== null ? "password stored" : "PASSWORD MISSING";

/** The inboxes on file; none when the file does not exist yet. */
function inboxesOnFile(): MailInbox[] {
  return fs.existsSync(mailInboxesConfigPath()) ? loadMailInboxes() : [];
}

// -- Steps ------------------------------------------------------------------------------------------

type Step = { title: string; status(ctx: Ctx): string; run(ctx: Ctx): Promise<void> };

const PROVIDER_NAMES: Record<MailProvider, string> = { gmail: "Gmail", proton: "Proton" };

const PROVIDER_HELP: Record<MailProvider, readonly string[]> = {
  gmail: [
    "Gmail does not take your normal password here. It needs an \"app password\": 16 letters that",
    "Google makes for one program, and that you can cancel later without touching your account.",
    "  1. Turn on 2-Step Verification for the Google account (myaccount.google.com, Security).",
    "  2. Open https://myaccount.google.com/apppasswords, create one named nw-tracker, copy the 16 letters.",
    "  3. Old accounts only: in Gmail's settings, \"Forwarding and POP/IMAP\", IMAP must be enabled.",
  ],
  proton: [
    "Proton Mail cannot be read directly: it needs Proton Mail Bridge, an app from Proton that",
    "works only with a PAID Proton plan.",
    "  1. Install Bridge from https://proton.me/mail/bridge, open it and sign in.",
    "  2. Leave it open: mail can be read only while Bridge is running on this computer.",
    "  3. In Bridge, open your account's \"Mailbox details\" and copy the password shown under IMAP.",
    "What is stored is that Bridge password, NOT the password of your Proton account.",
  ],
};

const PASSWORD_QUESTION: Record<MailProvider, string> = { gmail: "Paste the Gmail app password", proton: "Paste the Bridge password" };

function mailFailureHelp(inbox: MailInbox, result: Exclude<MailCheckResult, { ok: true }>): string[] {
  if (result.kind === "auth") {
    return inbox.provider === "gmail"
      ? ["Gmail refused the password. It must be an app password (16 letters), not the account's own, and the address must be the account's."]
      : ["Bridge refused the password. It must be the one Bridge shows under \"Mailbox details\", not the Proton account's."];
  }
  if (result.kind === "connection") {
    return inbox.provider === "gmail"
      ? ["Gmail could not be reached. Check the internet connection and try again."]
      : ["Proton Mail Bridge did not answer. Open the Bridge app, wait until it says it is connected, and try again."];
  }
  return ["The mailbox could not be opened."];
}

/**
 * Open an inbox's mailbox with the typed password, and only then store it (or when the person says
 * to keep it unchecked): a typo must not replace a password that works. False when the person gives
 * the inbox up, which leaves the Keychain as it was; so does keeping a password stored before.
 * `useStored`: the mailbox is opened with the stored password first, and one is typed only if the person then says so.
 */
async function setInboxPassword(ctx: Ctx, inbox: MailInbox, useStored = false): Promise<boolean> {
  const t = ctx.terminal;
  const store = (password: string): void => {
    ctx.keychain.store(inbox.keychain_service, inbox.address, password);
    t.say("Stored in the Keychain.");
  };
  const hadPassword = ctx.keychain.storedAccount(inbox.keychain_service, inbox.address) !== null;
  let typed: string | null = null;
  let stored = useStored;
  for (;;) {
    // Google shows an app password in four groups; the spaces (no-break ones when copied) are not part of it.
    const clean = inbox.provider === "gmail" ? (value: string) => value.replace(/\s+/g, "") : undefined;
    if (!stored) typed ??= await askSecret(t, PASSWORD_QUESTION[inbox.provider], clean);
    t.say(`Checking ${inbox.address} (opening the mailbox, reading nothing)...`);
    const result = await ctx.checks.mail(inbox, typed);
    if (result.ok) {
      t.say("It works.");
      if (typed !== null) store(typed);
      return true;
    }
    for (const line of mailFailureHelp(inbox, result)) t.say(line);
    t.say(`(what the server said: ${result.message})`);
    t.say(hadPassword ? "Nothing was changed: the password stored before is still the one in the Keychain." : "Nothing was stored.");
    const always = { p: "type the password again", t: "try again as it is", k: "store it anyway and keep the inbox unchecked", d: "drop this inbox" };
    // Only where there is one: a password typed now is the one that failed, the stored one may well work.
    const old = { o: stored ? "keep the stored password and leave the inbox unchecked" : "keep the old password, the one stored before" };
    const options: Record<string, string> = stored
      ? { p: "type another password", t: always.t, ...old, d: always.d }
      : hadPassword
        ? { p: always.p, t: always.t, ...old, k: always.k, d: always.d }
        : always;
    const next = await choose(t, "What now?", options, "p");
    if (next === "o") {
      t.say(`Kept: ${inbox.address} goes on with the password stored before.`);
      return true;
    }
    if (next === "k" && typed !== null) {
      store(typed);
      return true;
    }
    if (next === "d") return false;
    if (next === "p") {
      if (stored) for (const line of PROVIDER_HELP[inbox.provider]) t.say(line);
      typed = null;
      stored = false;
    }
  }
}

async function addInbox(ctx: Ctx, inboxes: MailInbox[]): Promise<void> {
  const t = ctx.terminal;
  const address = await askText(t, "E-mail address of the inbox", null, (value) =>
    emailProblem(value) ?? (inboxes.some((i) => canonicalAccount(i.address) === canonicalAccount(value)) ? "That inbox is already in the list." : null)
  );
  const provider: MailProvider =
    mailProviderOf(address) ?? ((await choose(t, "Which service is it? (only these two can be read for now)", { g: "Gmail", p: "Proton" }, "g")) === "g" ? "gmail" : "proton");
  // The address is the Keychain account: an item already there gives its spelling.
  const stored = ctx.keychain.storedAccount(mailInboxOf(address, provider).keychain_service, address);
  const inbox = mailInboxOf(stored ?? canonicalAccount(address), provider);
  const keep = stored !== null && (await keepStoredPassword(t, PROVIDER_NAMES[provider], inbox.address));
  if (!keep) {
    t.say();
    for (const line of PROVIDER_HELP[provider]) t.say(line);
    t.say();
  }
  if (!(await setInboxPassword(ctx, inbox, keep))) return;
  // The database backup mail goes to the first inbox, which must be Gmail: a first Gmail inbox goes in front.
  if (provider === "gmail" && !inboxes.some((i) => i.provider === "gmail")) inboxes.unshift(inbox);
  else inboxes.push(inbox);
}

const mailStep: Step = {
  title: "Mail inboxes",
  status(ctx) {
    if (switchOf(ctx, "mail") === false) return "off";
    const inboxes = inboxesOnFile();
    if (inboxes.length === 0) return "not set up yet";
    const state = switchOf(ctx, "mail") === true ? "on" : "not set up yet, found";
    return `${state}: ${inboxes.map((i) => `${i.address} (${PROVIDER_NAMES[i.provider]}, ${passwordState(ctx, i.keychain_service, i.address)})`).join(", ")}`;
  },
  async run(ctx) {
    const t = ctx.terminal;
    t.say("Most of what the tracker knows arrives by mail: bank and card statements, payment receipts,");
    t.say("transfer notices, broker mails, bills. It reads your inbox (it never sends or deletes) and");
    t.say("builds your accounts from those documents. You can give it one inbox or several.");
    if (!(await yesNo(t, "Should the tracker read your mail?", switchOf(ctx, "mail") ?? true))) {
      setSwitch(ctx, "mail", false);
      t.say("Mail is off. The sources that only arrive by mail will stay empty.");
      return;
    }
    const inboxes: MailInbox[] = [];
    for (const inbox of inboxesOnFile()) {
      const stored = ctx.keychain.storedAccount(inbox.keychain_service, inbox.address) !== null;
      t.say(`${inbox.address} (${PROVIDER_NAMES[inbox.provider]}): ${stored ? "password stored" : "no password stored"}.`);
      const what = await choose(t, "Keep this inbox?", { k: "keep", p: "keep and type its password again", r: "remove" }, stored ? "k" : "p");
      if (what === "r") continue;
      if (what === "p" && !(await setInboxPassword(ctx, inbox))) continue;
      inboxes.push(inbox);
    }
    while (inboxes.length === 0 || (await yesNo(t, "Add another inbox?", false))) {
      const before = inboxes.length;
      await addInbox(ctx, inboxes);
      if (inboxes.length === before && inboxes.length === 0 && !(await yesNo(t, "No inbox is set. Try another one?", true))) break;
    }
    if (inboxes.length === 0) {
      setSwitch(ctx, "mail", false);
      t.say("No inbox was set, so mail is off. Run npm run setup again to add one.");
      return;
    }
    saveMailInboxes(inboxes);
    setSwitch(ctx, "mail", true);
    if (inboxes[0]?.provider !== "gmail") t.say("Note: the nightly copy of the database is kept in a Gmail inbox; with none in the list, that one step will fail.");
    t.say(`Mail is on: ${inboxes.map((i) => i.address).join(", ")}.`);
  },
};

/** Ask the RUT and write it wherever a reader looks for it. */
async function askRut(ctx: Ctx): Promise<string> {
  const t = ctx.terminal;
  const typed = await askText(t, "Your RUT, with its verifier digit (like 12345678-5)", ctx.config.rut ?? null, (value) =>
    rutVerifierHolds(value) ? null : "That is not a valid RUT: the verifier digit does not match the numbers. Check for a typo."
  );
  const rut = formatRut(typed);
  ctx.config.rut = rut;
  save(ctx);
  // A lender's file already there gets the new RUT too: its sign-in reads it.
  const files: FetchFileName[] = [...RUT_FILES, ...AUTOMATIC_LENDERS.map((lender) => lender.id).filter((id) => readFetchFile(id) !== null)];
  for (const file of files) {
    const patch = rutPatch(file, rut);
    if (patch.rut !== undefined) writeFetchFile(file, patch);
  }
  return rut;
}

/** What to write so that a source's file holds `rut`; one that already does keeps its own spelling. */
function rutPatch(file: FetchFileName, rut: string): { rut?: string } {
  const onFile = fetchFileText(file, "rut");
  return onFile !== null && normalizeRut(onFile) === normalizeRut(rut) ? {} : { rut };
}

const rutStep: Step = {
  title: "Your RUT",
  status: (ctx) => (ctx.config.rut ? formatRut(ctx.config.rut) : "not set yet"),
  async run(ctx) {
    const t = ctx.terminal;
    t.say("Banks lock the PDFs they mail you with numbers taken from your RUT (Santander and Lider");
    t.say("statements, the unemployment fund, payslips), and several sites sign in with it. It is asked");
    t.say("once, and kept in the cfraser/ folder of this computer, which is never uploaded.");
    await askRut(ctx);
    t.say("Saved.");
  },
};

/** A site the tracker signs in to with a RUT or an e-mail and a password. */
type LoginSource = {
  id: Exclude<SourceId, "mail" | "fintual" | "buda">;
  name: string;
  identifier: "rut" | "email";
  about: readonly string[];
  /** What the password is called at that site. */
  password: string;
  /** What its reader needs on this computer besides Chrome, installed when the site is switched on. */
  installReader?: (ctx: Ctx) => void;
  /** What the person still does once, said when the site is switched on. */
  firstSignIn?: readonly string[];
  emailQuestion?: string;
  /** The AFC: its site takes its own clave or ClaveÚnica, and the person says which (`askAfcLogin`). */
  asksClaveUnica?: boolean;
  /** Buk: each employer has its own address, and the person says which (`askBukSite`). */
  asksSite?: boolean;
};

/** What switching a site off leaves on: a switch covers the site's sign-in, the mail switch everything mailed. */
const mailStillRead = (ctx: Ctx): string => (switchOf(ctx, "mail") === false ? "" : " What it mails you is still read with your mail.");

/** The Keychain service of a site's password: ClaveÚnica's own item when the AFC is signed in to with it. */
function loginService(source: LoginSource): string {
  return source.asksClaveUnica && afcLoginMethod() === "clave_unica" ? CLAVE_UNICA_KEYCHAIN_SERVICE : fetchKeychainService(source.id);
}

/** Which of its two sign-ins the AFC is read with; written to `afc-fetch.json`, where the fetcher reads it. */
async function askAfcLogin(ctx: Ctx): Promise<AfcLoginMethod> {
  const t = ctx.terminal;
  t.say("The AFC site takes either its own password or ClaveÚnica. With ClaveÚnica it mails you a");
  t.say("code at every sign-in, which the tracker reads from your inbox.");
  const picked = await choose(t, "Which one do you sign in with?", { a: "the AFC site's own clave", c: "ClaveÚnica" }, afcLoginMethod() === "clave_unica" ? "c" : "a");
  const login: AfcLoginMethod = picked === "c" ? "clave_unica" : "afc";
  writeFetchFile("afc", { login });
  if (login === "clave_unica" && switchOf(ctx, "mail") !== true) t.say("Note: mail is off, so the code cannot be read and this sign-in will not finish. Turn mail on (step 1).");
  return login;
}

/** The Buk address on file as the fetcher reads it; null when there is none it would take. */
const bukSiteOnFile = (): string | null => bukSiteOrigin(fetchFileText("buk", "site") ?? "");

/** The address of the employer's Buk site; written to `buk-fetch.json`, where the fetcher reads it. */
async function askBukSite(t: Terminal): Promise<void> {
  const typed = await askText(t, "Your employer's Buk address, copied from the browser", bukSiteOnFile(), (value) =>
    bukSiteOrigin(value) === null ? `That is not an employer's Buk address. It looks like ${BUK_SITE_EXAMPLE}, https:// included.` : null
  );
  const site = bukSiteOrigin(typed);
  if (site === null) throw new Error("setup: the Buk address was accepted and is none");
  writeFetchFile("buk", { site });
}

/** The file's sign-in name: also the Keychain account of the password. */
const loginAccount = (source: LoginSource): string | null => fetchFileText(source.id, source.identifier);

/** A RUT in its one spelling, whatever the file's; an e-mail as it is. */
const shownAccount = (source: LoginSource, account: string): string => (source.identifier === "rut" ? formatRut(account) : account);

function loginStatus(ctx: Ctx, source: LoginSource): string {
  const enabled = switchOf(ctx, source.id);
  if (enabled === false) return "sign-in off";
  const account = loginAccount(source);
  if (enabled === undefined) return account ? `not set up yet (found ${shownAccount(source, account)})` : "not set up yet";
  if (account && source.asksSite && bukSiteOnFile() === null) return "on, but its ADDRESS IS MISSING: run this step again";
  const how = source.asksClaveUnica && afcLoginMethod() === "clave_unica" ? " with ClaveÚnica" : "";
  return account ? `on: ${shownAccount(source, account)}${how}, ${passwordState(ctx, loginService(source), account)}` : "on, but its file is missing: run this step again";
}

/** Whether to sign in to a site, and with what: its file, its password in the Keychain and its switch. */
async function runLogin(ctx: Ctx, source: LoginSource): Promise<void> {
  const t = ctx.terminal;
  const before = loginAccount(source);
  // Not decided here yet: a password already in the Keychain means it was set up by hand.
  const fallback = switchOf(ctx, source.id) ?? (before !== null && ctx.keychain.storedAccount(loginService(source), before) !== null);
  if (!(await yesNo(t, `Should the tracker sign in to ${source.name}?`, fallback))) {
    setSwitch(ctx, source.id, false);
    t.say(`${source.name}: the tracker will not sign in there.${mailStillRead(ctx)}`);
    return;
  }
  // Every RUT file is written when the RUT is asked (Buk's too: it opens the payslip PDFs); here it is asked only if it never was.
  const rut = source.identifier === "rut" || source.id === "buk" ? (ctx.config.rut ?? (await askRut(ctx))) : null;
  if (source.asksSite) await askBukSite(t);
  if (source.identifier === "email") {
    const email = await askText(t, source.emailQuestion ?? `The e-mail you sign in to ${source.name} with`, before, emailProblem);
    writeFetchFile(source.id, { email });
  } else if (before === null && rut !== null) {
    writeFetchFile(source.id, { rut });
  }
  const written = loginAccount(source);
  if (written === null) throw new Error(`setup: ${source.id}-fetch.json holds no ${source.identifier} after it was written`);
  const claveUnica = source.asksClaveUnica === true && (await askAfcLogin(ctx)) === "clave_unica";
  const service = loginService(source);
  const stored = ctx.keychain.storedAccount(service, written);
  // The file states the item's own spelling: not every reader of it looks for another one.
  const account = stored ?? (source.identifier === "email" ? canonicalAccount(written) : written);
  if (account !== written) writeFetchFile(source.id, { [source.identifier]: account });
  if (stored === null || !(await keepStoredPassword(t, claveUnica ? "ClaveÚnica" : source.name, shownAccount(source, account)))) {
    ctx.keychain.store(service, account, await askSecret(t, claveUnica ? "Your ClaveÚnica" : `Your ${source.password}`));
    t.say("Stored in the Keychain.");
  }
  setSwitch(ctx, source.id, true);
  t.say(`${source.name} is on. No test sign-in was made (these sites block a password after a few`);
  t.say("wrong tries): if it was mistyped, the first run says so and stops trying until you run setup again.");
  source.installReader?.(ctx);
  for (const line of source.firstSignIn ?? []) t.say(line);
}

/** The answers are saved either way: a failed install is said, and `npm start` tries it again. */
function installLiderReader(ctx: Ctx): void {
  try {
    ctx.installLiderReader();
  } catch (err) {
    ctx.terminal.say(`What reads its site was not installed: ${err instanceof Error ? err.message : String(err)}`);
    ctx.terminal.say(`npm start tries again. If it is running already, run this once: ${LIDER_READER_BUILD_COMMAND}`);
  }
}

function loginStep(source: LoginSource): Step {
  return {
    title: source.name,
    status: (ctx) => loginStatus(ctx, source),
    async run(ctx) {
      for (const line of source.about) ctx.terminal.say(line);
      await runLogin(ctx, source);
    },
  };
}

// -- The mortgage ---------------------------------------------------------------------------------

/** A lender's portal as a site to sign in to. */
const lenderLogin = (id: AutomaticLenderId): LoginSource => {
  const lender = automaticLender(id);
  return { id: lender.id, name: lender.name, identifier: "rut", about: lender.about, password: lender.password };
};

/** Nothing of the lenders other than `keep` is read: their portal is off, and a file that holds nothing of the person's goes. */
function switchOtherLendersOff(ctx: Ctx, keep: AutomaticLenderId | null): void {
  for (const lender of AUTOMATIC_LENDERS) {
    if (lender.id === keep) continue;
    setSwitch(ctx, lender.id, false);
    removeFetchFileWithoutOwnKeys(lender.id);
  }
}

const NEW_PROPERTY_HELP = 'In the app, Control panel > Accounts > "New property" adds the property and its loan.';

/** A lender the code reads: its portal's sign-in is offered, and what it mails is read either way. */
async function askAutomaticLender(ctx: Ctx, id: AutomaticLenderId): Promise<void> {
  const t = ctx.terminal;
  const lender = automaticLender(id);
  for (const line of lender.about) t.say(line);
  ctx.config.mortgage = { lender: id };
  switchOtherLendersOff(ctx, id);
  save(ctx);
  const mailRead = switchOf(ctx, "mail") !== false;
  t.say(mailRead ? "Saved. Nothing else is asked about how you pay: the payment is found on your cards and accounts." : "Saved.");
  await runLogin(ctx, lenderLogin(id));
  const portalRead = switchOf(ctx, id) === true;
  if (!mailRead && !portalRead) {
    t.say(`Nothing is read from ${lender.name} here: the loan's payments are kept by hand in the app.`);
    t.say(NEW_PROPERTY_HELP);
    return;
  }
  t.say(`${NEW_PROPERTY_HELP} What ${lender.name} sends before`);
  t.say("that is kept, and the app says when it is waiting for the loan.");
  if (portalRead) {
    t.say("The portal states only the last payments. They fill in the loan when it opens with the balance owed just");
    t.say("before them (the app says how much, once the portal was read); older payments are entered by hand.");
  } else {
    t.say("Without the portal, a payment's detail (principal, interest, insurance) is entered by hand on the loan's page.");
  }
}

const mortgageStep: Step = {
  title: "Mortgage",
  status(ctx) {
    const mortgage = ctx.config.mortgage;
    if (mortgage === undefined) return "not set up yet";
    if (mortgage.lender === "none") return "none";
    if (mortgage.lender === "other") return "at another lender, kept by hand in the app";
    return `${automaticLender(mortgage.lender).name}; its portal: ${loginStatus(ctx, lenderLogin(mortgage.lender))}`;
  },
  async run(ctx) {
    const t = ctx.terminal;
    // With no answer stored, a card on a lender's file is one: Enter must not switch its mails off.
    const before = ctx.config.mortgage ?? mortgageByCardOnFile();
    const names = AUTOMATIC_LENDERS.map((lender) => lender.name).join(", ");
    t.say(`A mortgage's payments are read by themselves only from: ${names}. A property and its loan at`);
    t.say("any other lender work too, added and kept by hand in the app.");
    if (!(await yesNo(t, "Do you have a mortgage?", before !== undefined && before.lender !== "none"))) {
      ctx.config.mortgage = { lender: "none" };
      switchOtherLendersOff(ctx, null);
      t.say("No mortgage: nothing is read for one.");
      return;
    }
    const options: Record<string, string> = { ...Object.fromEntries(AUTOMATIC_LENDERS.map((lender, i) => [String(i + 1), lender.name])), o: "another lender" };
    const current = before === undefined || before.lender === "none" || before.lender === "other" ? "o" : String(AUTOMATIC_LENDERS.findIndex((lender) => lender.id === before.lender) + 1);
    const picked = await choose(t, "Which lender is it with?", options, current);
    const lender = picked === "o" ? undefined : AUTOMATIC_LENDERS[Number(picked) - 1];
    if (lender) return askAutomaticLender(ctx, lender.id);
    ctx.config.mortgage = { lender: "other" };
    switchOtherLendersOff(ctx, null);
    t.say(`Saved. Nothing is read from that lender. ${NEW_PROPERTY_HELP}`);
    t.say("Then, on the loan's page, declare how the payment shows at the bank, so each one is tied to the loan.");
  },
};

const fintualStep: Step = {
  title: "Fintual",
  status(ctx) {
    const enabled = switchOf(ctx, "fintual");
    if (enabled === false) return "sign-in off";
    const email = ctx.config.fintual?.email;
    if (enabled === undefined) return "not set up yet";
    return email ? `on: ${email}, ${passwordState(ctx, FINTUAL_KEYCHAIN_SERVICE, email)}` : "on, without an e-mail: run this step again";
  },
  async run(ctx) {
    const t = ctx.terminal;
    t.say("Fintual: its mails (deposits, withdrawals, purchases) are read with the rest of your mail.");
    t.say("Signing in adds the balance and interest of its dollar wallet (the US dollars you keep at Fintual,");
    t.say("outside any fund), which no mail announces.");
    if (!(await yesNo(t, "Do you use Fintual and want the tracker to sign in to it?", switchOf(ctx, "fintual") ?? false))) {
      setSwitch(ctx, "fintual", false);
      t.say(`Fintual: the tracker will not sign in there.${mailStillRead(ctx)}`);
      return;
    }
    const before = ctx.config.fintual?.email ?? null;
    const typed = await askText(t, "The e-mail you sign in to Fintual with", before, emailProblem);
    const email = await keepServiceItem(ctx, FINTUAL_KEYCHAIN_SERVICE, "Fintual", typed, before, "Your Fintual password");
    ctx.config.fintual = { email };
    setSwitch(ctx, "fintual", true);
    t.say("Fintual is on.");
    t.say("Its dollar wallet is read with a session, which a sign-in in a Chrome window gets: the tracker");
    t.say("types your e-mail and password there once, and reads the code Fintual mails you from your inbox.");
    const inboxes = switchOf(ctx, "mail") === false ? [] : inboxesOnFile();
    if (inboxes.length === 0) {
      t.say("Mail is not set up here, so that code cannot be read and Fintual is not signed in to. Set up the");
      t.say(`mail (step 1), then run this step again or: ${FINTUAL_SESSION_COMMAND}`);
      return;
    }
    if (!inboxes.some((i) => canonicalAccount(i.address) === canonicalAccount(email))) {
      t.say(`Note: ${email} is not one of the inboxes the tracker reads. The sign-in finishes only if`);
      t.say(`Fintual's code also reaches ${inboxes.map((i) => i.address).join(" or ")}.`);
    }
    const lacking = ctx.prerequisites({ version: 1, sources: { fintual: { enabled: true } } });
    if (lacking.length > 0) {
      for (const problem of lacking) t.say(problem);
      t.say(`Not signed in. Do it later with: ${FINTUAL_SESSION_COMMAND}`);
      return;
    }
    // After a sign-in that did not finish, Enter must not send the same password again.
    let fallback = true;
    for (;;) {
      if (!(await yesNo(t, "Sign in to Fintual now?", fallback))) {
        t.say(`Not signed in. Do it later with: ${FINTUAL_SESSION_COMMAND}`);
        return;
      }
      try {
        await ctx.fintualSignIn(email);
        t.say("Signed in: the session is kept in the Keychain.");
        return;
      } catch (err) {
        fallback = false;
        t.say(`The sign-in did not finish: ${err instanceof Error ? err.message : String(err)}`);
        t.say("If the password was mistyped, run this step again and answer n to keeping it: a few");
        t.say("refused sign-ins can lock the account.");
      }
    }
  },
};

const BCENTRAL_KEYCHAIN_SERVICE = "nw-tracker-bcentral";

/**
 * An e-mail sign-in whose password the server finds by its service alone, so its item is one:
 * an earlier address's goes, and only once the new one is stored. `typed` is what was just asked.
 */
async function keepServiceItem(ctx: Ctx, service: string, name: string, typed: string, before: string | null, question: string): Promise<string> {
  const t = ctx.terminal;
  const stored = ctx.keychain.storedAccount(service, typed);
  const email = stored ?? canonicalAccount(typed);
  if (stored === null || !(await keepStoredPassword(t, name, email))) {
    ctx.keychain.store(service, email, await askSecret(t, question));
    t.say("Stored in the Keychain.");
  }
  if (before !== null && canonicalAccount(before) !== canonicalAccount(email)) ctx.keychain.remove(service, before);
  return email;
}

const bcentralStep: Step = {
  title: "Banco Central",
  status(ctx) {
    const email = ctx.config.bcentral?.email;
    return email ? `on: ${email}, ${passwordState(ctx, BCENTRAL_KEYCHAIN_SERVICE, email)}` : "not set up";
  },
  async run(ctx) {
    const t = ctx.terminal;
    const before = ctx.config.bcentral?.email ?? null;
    t.say("Optional. A Banco Central (BDE) account adds the observed dollar and euro, the CPI index and UF/UTM before");
    t.say("2013, which the tax pages and the wealth percentile need. Without it UF, UTM and official CPI come from the SII.");
    if (!(await yesNo(t, "Do you have a Banco Central (BDE) account?", before !== null))) {
      if (before !== null) t.say("Nothing changed: the password stored stays in use.");
      return;
    }
    const typed = await askText(t, "The e-mail of your Banco Central account", before, emailProblem);
    const email = await keepServiceItem(ctx, BCENTRAL_KEYCHAIN_SERVICE, "Banco Central", typed, before, "Your Banco Central password");
    ctx.config.bcentral = { email };
    save(ctx);
    t.say("Banco Central is set. A .env that names BCENTRAL_EMAIL and BCENTRAL_PASSWORD is read first.");
  },
};

/** Asks for Buda's key and its secret, hidden, or for the one that is not kept, and stores them. */
async function storeBudaKey({ terminal: t, keychain }: Pick<SetupDeps, "terminal" | "keychain">, keeps: { key: boolean; secret: boolean }): Promise<void> {
  const trimmed = (typed: string): string => typed.trim();
  // Both are typed before either is stored: half a pair signs nothing.
  const key = keeps.key ? null : await askSecret(t, "Paste the Buda API key", trimmed);
  const secret = keeps.secret ? null : await askSecret(t, "Paste the Buda API secret", trimmed);
  if (key !== null) keychain.store(BUDA_KEYCHAIN_SERVICE, BUDA_KEY_ACCOUNT, key);
  if (secret !== null) keychain.store(BUDA_KEYCHAIN_SERVICE, BUDA_SECRET_ACCOUNT, secret);
  if (key !== null || secret !== null) t.say("Stored in the Keychain.");
}

const BUDA_READ_ONLY_KEY = [
  "Create a READ-ONLY key: give it the read permission alone, never one to trade or withdraw. The tracker",
  "only ever reads, but Buda has no way to ask what a key may do, so this cannot be checked for you.",
  "Buda gives two texts, the key and its secret, and shows the secret once.",
];
const BUDA_NEXT = [
  "Buda is on, from the next nightly run. To see first what it would write, without writing:",
  "  npm run fetch:buda -w nw-tracker-ingest",
  "If the tracker already holds Buda movements, the nightly run writes nothing until you apply it once yourself:",
  "  npm run fetch:buda -w nw-tracker-ingest -- --apply",
];

/**
 * `npm run setup:buda`: the wizard's Buda key and nothing else of the setup, for an installation already set up. With no
 * setup file every source is on, and none is made: one that names Buda alone would switch the others off.
 */
export async function runBudaKeySetup(deps: Pick<SetupDeps, "terminal" | "keychain" | "platform">): Promise<"done" | "unsupported"> {
  const t = deps.terminal;
  if (deps.platform !== "darwin") {
    t.say("The key is kept in the macOS Keychain, so this runs on a Mac only. Nothing was asked and nothing was changed.");
    return "unsupported";
  }
  // Read before anything is asked: a file that does not parse stops here, with nothing stored.
  const hasFile = loadSetupConfig() !== null;
  for (const line of BUDA_READ_ONLY_KEY) t.say(line);
  await storeBudaKey(deps, { key: false, secret: false });
  if (hasFile) switchSourceOn("buda");
  for (const line of BUDA_NEXT) t.say(line);
  return "done";
}

const budaStep: Step = {
  title: "Buda",
  status(ctx) {
    const enabled = switchOf(ctx, "buda");
    if (enabled !== true) return enabled === false ? "off" : "not set up yet";
    const lacking = [BUDA_KEY_ACCOUNT, BUDA_SECRET_ACCOUNT].filter((account) => ctx.keychain.storedAccount(BUDA_KEYCHAIN_SERVICE, account) === null);
    return lacking.length === 0 ? "on: API key and secret stored" : `on, but MISSING in the Keychain: ${lacking.join(", ")}`;
  },
  async run(ctx) {
    const t = ctx.terminal;
    const isStored = (account: string): boolean => ctx.keychain.storedAccount(BUDA_KEYCHAIN_SERVICE, account) !== null;
    t.say("Optional. Buda.com, the crypto exchange: its trades, deposits and withdrawals are read once a day with an");
    t.say("API key, which you create on its site, in your account's settings, \"API Keys\".");
    if (!(await yesNo(t, "Should the tracker read your Buda account?", switchOf(ctx, "buda") ?? isStored(BUDA_KEY_ACCOUNT)))) {
      setSwitch(ctx, "buda", false);
      t.say("Buda: its API is not read. History files put in cfraser/buda are still imported.");
      return;
    }
    for (const line of BUDA_READ_ONLY_KEY) t.say(line);
    const keepsKey = isStored(BUDA_KEY_ACCOUNT) && (await keepStored(t, "A Buda API key"));
    // A new key comes with its own secret: the old one is not offered.
    const keepsSecret = keepsKey && isStored(BUDA_SECRET_ACCOUNT) && (await keepStored(t, "Its secret"));
    await storeBudaKey(ctx, { key: keepsKey, secret: keepsSecret });
    setSwitch(ctx, "buda", true);
    for (const line of BUDA_NEXT) t.say(line);
  },
};

const secStep: Step = {
  title: "SEC contact e-mail",
  status(ctx) {
    const sec = ctx.config.sec;
    if (sec === undefined) return "not set up yet";
    return sec.contact_email === null ? "off" : `on: ${sec.contact_email}`;
  },
  async run(ctx) {
    const t = ctx.terminal;
    const before = ctx.config.sec?.contact_email ?? null;
    t.say("Optional. The SEC, the US markets regulator, publishes who issues each US-listed stock and fund, which the US");
    t.say("estate-tax page needs. It asks every program that reads its site to name a contact e-mail, sent with each request.");
    if (await yesNo(t, "Read it, giving the SEC an e-mail of yours?", before !== null)) {
      ctx.config.sec = { contact_email: await askText(t, "The e-mail to give the SEC", before ?? inboxesOnFile()[0]?.address ?? null, emailProblem) };
      t.say("The SEC's records are read from the next nightly run. A .env that names SEC_USER_AGENT is read first.");
    } else {
      ctx.config.sec = { contact_email: null };
      t.say("The SEC's records are not read.");
    }
    save(ctx);
  },
};

const backupPassphraseStored = (ctx: Pick<Ctx, "keychain">): boolean => ctx.keychain.storedAccount(DB_BACKUP_KEYCHAIN_SERVICE, DB_BACKUP_KEYCHAIN_ACCOUNT) !== null;

/**
 * The copies that leave the machine. The wizard stores no passphrase: losing it loses every copy, so
 * the person makes it, keeps it in a password manager and puts it in the Keychain (README, "Backups").
 */
const backupsStep: Step = {
  title: "Backups off this computer",
  status: (ctx) => (ctx.config.backups?.enabled !== true ? "off" : backupPassphraseStored(ctx) ? "on" : "on, but PASSPHRASE MISSING"),
  async run(ctx) {
    const t = ctx.terminal;
    t.say("Optional. Every night a sealed copy of the database can go to a label of your first Gmail inbox, and a");
    t.say("sealed copy of the cfraser/ folder to Google Drive. Both are locked with a passphrase kept in the Keychain.");
    t.say("The daily snapshots kept on this computer (server/data/snapshots) are made either way.");
    if (!backupPassphraseStored(ctx)) {
      // Turned on before: only an answer turns them off. Left on they fail every night, which is said in the app.
      if (ctx.config.backups?.enabled === true) {
        t.say('They are on, but their passphrase is not in the Keychain: until it is stored again (README, "Backups")');
        t.say("no copy can be made, and each night's try fails.");
        const keep = await yesNo(t, "Keep them on?", true);
        ctx.config.backups = { enabled: keep };
        save(ctx);
        t.say(keep ? "Backups stay on, and wait for the passphrase." : "Backups are off.");
        return;
      }
      ctx.config.backups = { enabled: false };
      save(ctx);
      t.say('They are off: no passphrase is stored. README, "Backups", says how to turn them on.');
      return;
    }
    const enabled = await yesNo(t, "A backup passphrase is stored. Make those copies every night?", ctx.config.backups?.enabled ?? false);
    ctx.config.backups = { enabled };
    save(ctx);
    t.say(enabled ? "Backups are on, from the next nightly run." : "Backups are off.");
  },
};

const RUT_ABOUT = "It signs in with your RUT.";

const STEPS: readonly Step[] = [
  mailStep,
  rutStep,
  loginStep({
    id: "santander",
    name: "Banco Santander",
    identifier: "rut",
    about: ["Banco Santander: the statements come by mail. Signing in to the bank's site adds each day's", `card and account movements, before any statement. ${RUT_ABOUT}`],
    password: "Santander web password (clave)",
  }),
  loginStep({
    id: "lider",
    name: "Lider BCI card",
    identifier: "rut",
    about: ["Lider BCI card: its statement comes by mail. Signing in to the card's site adds the purchases", `not billed yet. ${RUT_ABOUT} That site blocks the password after three wrong tries.`, "It also asks to verify you are human, which the tracker passes by itself. If you say yes, what reads", "the site is installed right after: it downloads Python packages and a browser, a few minutes, once."],
    password: "Lider BCI card site password (clave)",
    installReader: installLiderReader,
    firstSignIn: [
      "The tracker signs in there by itself. To pass the site's check yourself instead, set \"solve_bot_check\": false",
      "in cfraser/lider-fetch.json, then sign in at this computer's screen, with npm start running:",
      `  ${LIDER_HAND_CHECK_COMMAND}`,
    ],
  }),
  fintualStep,
  loginStep({
    id: "racional",
    name: "Racional",
    identifier: "email",
    about: ["Racional: its mails are read with the rest. Signing in to the app reads your holdings and", "movements. The first sign-in on this computer asks for your passkey, so someone must be there."],
    password: "Racional password",
  }),
  loginStep({
    id: "afp-uno",
    name: "AFP UNO",
    identifier: "rut",
    about: [`AFP UNO (pension fund): reads your balance and certificates. ${RUT_ABOUT}`, "No other AFP can be signed in to yet."],
    password: "AFP UNO password (clave)",
  }),
  loginStep({
    id: "afc",
    name: "AFC (unemployment fund)",
    identifier: "rut",
    about: [`AFC, the unemployment insurance fund: reads your balance and certificate. ${RUT_ABOUT}`],
    password: "AFC password (the AFC site's own clave)",
    asksClaveUnica: true,
  }),
  loginStep({
    id: "buk",
    name: "Buk (payslips)",
    identifier: "email",
    about: [
      "Buk is a payroll website that some employers use: where yours does, it is the site you open with your",
      "work e-mail to see your payslips, and signing in there downloads them. Each employer has its own address",
      `there, like ${BUK_SITE_EXAMPLE}, which is asked next. If you have never heard of Buk, say no:`,
      "any other employer's payslips are uploaded as PDF, or typed, in the app: Flows, then Income.",
    ],
    password: "Buk password",
    emailQuestion: "Your WORK e-mail, the one you sign in to Buk with",
    asksSite: true,
  }),
  mortgageStep,
  bcentralStep,
  backupsStep,
  secStep,
  budaStep,
];

// -- The wizard ---------------------------------------------------------------------------------------

function showStatus(ctx: Ctx): void {
  STEPS.forEach((step, i) => ctx.terminal.say(`  ${String(i + 1).padStart(2)}. ${step.title}: ${step.status(ctx)}`));
}

async function runStep(ctx: Ctx, step: Step): Promise<void> {
  ctx.terminal.say();
  ctx.terminal.say(`── ${step.title} ──`);
  await step.run(ctx);
}

export async function runSetupWizard(deps: SetupDeps): Promise<"done" | "unsupported" | "missing"> {
  const t = deps.terminal;
  if (deps.platform !== "darwin") {
    t.say("Setup stores passwords in the macOS Keychain, and for now that is the only place it can");
    t.say("store them: it runs on a Mac only. Nothing was asked and nothing was changed.");
    return "unsupported";
  }
  // No source counted on: one that needs Chrome can only be switched off here, so its tool is asked for when it is used.
  const missing = deps.prerequisites(null);
  if (missing.length > 0) {
    t.say("Setup cannot start yet:");
    for (const problem of missing) t.say(`  - ${problem}`);
    return "missing";
  }
  const stored = loadSetupConfig();
  const ctx: Ctx = { ...deps, config: stored ?? { version: 1, sources: {} } };
  // A file from before the backups question: an installation whose passphrase is stored was making its copies, and keeps making them.
  if (stored !== null && stored.backups === undefined) ctx.config.backups = { enabled: backupPassphraseStored(ctx) };
  t.say("nw-tracker setup");
  t.say("Passwords go to the macOS Keychain and are never shown or written to a file. Everything");
  t.say("else is kept in the cfraser/ folder of this computer. Every source can be skipped, and you");
  t.say("can run this again at any time to change one.");
  if (stored === null) {
    for (const step of STEPS) await runStep(ctx, step);
  } else {
    for (;;) {
      t.say();
      t.say("This is what is set:");
      showStatus(ctx);
      const answer = (await t.ask("Type a number to change that one, \"all\" to go through every one, or just Enter to finish: ")).toLowerCase();
      if (answer === "") break;
      if (answer === "all") {
        for (const step of STEPS) await runStep(ctx, step);
        continue;
      }
      const step = /^\d+$/.test(answer) ? STEPS[Number(answer) - 1] : undefined;
      if (!step) {
        t.say(`Please type a number from 1 to ${STEPS.length}, "all", or Enter.`);
        continue;
      }
      await runStep(ctx, step);
    }
  }
  save(ctx);
  t.say();
  t.say("Setup is saved:");
  showStatus(ctx);
  t.say();
  t.say("Nothing has been imported yet: the app is still empty.");
  const beforeStart = ctx.prerequisites(ctx.config);
  if (beforeStart.length > 0) {
    t.say("Before it can start:");
    for (const problem of beforeStart) t.say(`  - ${problem}`);
  }
  t.say("Next, start it: npm start");
  t.say("That one command runs the app, the fetchers and their schedule, and makes the first import by itself.");
  if (resolveFintualCertificadoCsvPath() === null) {
    t.say("If you keep savings goals at Fintual, ask for the \"certificado de transacciones\" in its app: it is mailed to you, and read from there.");
  }
  t.say("It prints the address to open. Keep its terminal open: Ctrl+C there stops everything.");
  t.say("Run npm run setup again to change anything.");
  return "done";
}
