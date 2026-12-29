import { FINTUAL_GOALS_STEP_LABEL, SANTANDER_PROMOS_STEP_LABEL, type IngestStepFailureClass } from "nw-tracker-contracts";
import {
  BANK_SESSION_TIMEOUT_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  INBOX_PIPELINE_TIMEOUT_MS,
  MAIL_STEP_TIMEOUT_MS,
  PORTAL_STEP_TIMEOUT_MS,
  SERVER_TASK_TIMEOUT_MS,
} from "./stepTimeouts.js";
import { LIDER_READER_BUILD_COMMAND } from "../lider/readerEnv.js";
import { sourceSwitchedOff, type SourceId } from "../setup/setupConfig.js";
import type { AtomResource, IngestCommand, StepOutcome, StepRunner } from "./steps.js";

/** `fetch:lider-bci`'s exit status when a person has to sign in (`EXIT_HAND_CHECK`, lider_bci_fetch.py). */
export const LIDER_HAND_CHECK_EXIT_CODE = 3;
/** Its exit status when the program itself did not pass the check, or that latch refused the read (`EXIT_TURNSTILE`). */
export const LIDER_TURNSTILE_EXIT_CODE = 5;
/** The Lider login stalled on /login with nothing refusing the clave (`EXIT_LOGIN_STALL`, lider_bci_fetch.py). */
export const LIDER_LOGIN_STALL_EXIT_CODE = 4;
/** The shell found no program to run, its Python environment was never built; or the reader found it half built (`EXIT_NOT_INSTALLED`, lider_bci_fetch.py). */
const PROGRAM_MISSING_EXIT_CODE = 127;

/**
 * The atoms: every step the polls run, declared once (docs/ingest-polls-plan.md, «Atom
 * catalog»). An atom is one read of the outside world or one server task: the ingest script that
 * does it, the resource it holds, the time it may take, what must be in first, and its **forms**
 * — each way a poll runs it (arguments and the step label it is recorded under).
 *
 * **Labels are stored state.** The server compares a failed step's label with the previous
 * poll's (`server/src/dailyRunLog.ts`), so a label never changes with a rename here; `atoms.test.ts`
 * pins them unique per poll. The polls (`sourcesPoll.ts`, `mailPoll.ts`) own the order and the
 * gates (staged counts, server requests, vetoes); they only pick an atom and a form.
 */

export type Poll = "hourly" | "daily" | "mail";

/** What an atom holds while it runs (declared in `steps.ts`, which carries it on each command). */
export type { AtomResource };

/**
 * Data a step reads (`needs`) or brings in (`provides`). The polls declare their units' order and
 * dependencies by hand (`sourcesPoll.ts`, `mailPoll.ts`); `lanes.test.ts` holds them to this
 * registry: when a provider comes before a reader in the declared order, the lanes finish the
 * provider before the reader starts. `mail-staged` and `checking-xlsx` are what lands in
 * `cfraser/inbox/` (or the inbox pipeline's other inputs): their providers never run beside it.
 */
export type AtomNeed =
  | "card-lines"
  | "checking-lines"
  | "santander-session"
  | "lider-listing"
  | "mail-staged"
  | "checking-xlsx"
  | "broker-mail"
  | "fintual-catalog"
  | "fintual-docs"
  | "fintual-certificado"
  | "apple-mail"
  | "cartola-mail"
  | "payslip-mail"
  | "transfer-notices"
  | "utility-bills"
  | "metlife-receipts"
  | "shipment-mails"
  | "racional-read"
  | "broker-movements"
  | "payslips";

/** One way a poll runs an atom: the polls that run it this way, its step label and its arguments. */
export type AtomForm = { polls: readonly Poll[]; label: string; args: readonly string[] };

export type Atom<F extends Record<string, AtomForm> = Record<string, AtomForm>> = {
  id: string;
  /** A script of `ingest/package.json` (`server-task` for the server's tasks). */
  script: string;
  resource: AtomResource;
  /** Killed (its whole process group) after this long. */
  timeoutMs: number;
  needs: readonly AtomNeed[];
  provides: readonly AtomNeed[];
  /** `log`: a failure of this atom's steps is logged, never badged (a read nobody needs told it failed). */
  failure?: "log";
  /** The failure class an exit status of its script states (`IngestCommand.exitClasses`). */
  exitClasses?: Readonly<Record<number, IngestStepFailureClass>>;
  /** What an exit status of its script says went wrong (`IngestCommand.exitProblems`). */
  exitProblems?: Readonly<Record<number, string>>;
  /** The exit status by which its script says the bank's login is latched off (`IngestCommand.latchedExitCode`). */
  latchedExitCode?: number;
  /**
   * The source whose own sign-in or config the step needs: switched off in `cfraser/setup.json`, the
   * step is skipped (`runAtom`). A step that holds Gmail is the mail source's as well.
   */
  source?: SourceId;
  forms: F;
};

type Spec = {
  id: string;
  script: string;
  resource: AtomResource;
  timeoutMs?: number;
  needs?: readonly AtomNeed[];
  provides?: readonly AtomNeed[];
  failure?: "log";
  exitClasses?: Readonly<Record<number, IngestStepFailureClass>>;
  exitProblems?: Readonly<Record<number, string>>;
  latchedExitCode?: number;
  source?: SourceId;
};

function defineAtom<F extends Record<string, AtomForm>>(spec: Spec, forms: F): Atom<F> {
  return {
    id: spec.id,
    script: spec.script,
    resource: spec.resource,
    timeoutMs: spec.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS,
    needs: spec.needs ?? [],
    provides: spec.provides ?? [],
    ...(spec.failure ? { failure: spec.failure } : {}),
    ...(spec.exitClasses ? { exitClasses: spec.exitClasses } : {}),
    ...(spec.exitProblems ? { exitProblems: spec.exitProblems } : {}),
    ...(spec.latchedExitCode !== undefined ? { latchedExitCode: spec.latchedExitCode } : {}),
    ...(spec.source ? { source: spec.source } : {}),
    forms,
  };
}

const HOURLY = ["hourly"] as const;
const DAILY = ["daily"] as const;
const BOTH = ["hourly", "daily"] as const;
/** A mail command: the mail poll runs it minutes after its mail arrives, the daily poll every night. */
const MAILED = ["mail", "daily"] as const;
const ALL = ["hourly", "daily", "mail"] as const;

const form = (polls: readonly Poll[], label: string, ...args: string[]): AtomForm => ({ polls, label, args });
const dryLabel = (label: string) => `${label} (dry run)`;

/** `run` and `dry` (`--dry-run`): a fetcher or a mail pairer. */
type RunDry = { run: AtomForm; dry: AtomForm };
const runDry = (polls: readonly Poll[], label: string): RunDry => ({
  run: form(polls, label),
  dry: form(polls, dryLabel(label), "--dry-run"),
});

/** `apply` (`--apply`) and, for the polls that run it dry, `dry` (nothing written). */
type ApplyDry = { apply: AtomForm; dry: AtomForm };
const applyDry = (polls: readonly Poll[], label: string, dryPolls: readonly Poll[] = []): ApplyDry => ({
  apply: form(polls, `${label} (apply)`, "--apply"),
  dry: form(dryPolls, dryLabel(label)),
});

// -- Mail fetchers that stage files (Gmail) ------------------------------------------------------

function mailFetcher(id: string, script: string, polls: readonly Poll[], label: string, provides: readonly AtomNeed[]): Atom<RunDry> {
  return defineAtom({ id, script, resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, provides }, runDry(polls, label));
}

// -- Server tasks -----------------------------------------------------------------------------

function serverTaskAtom<F extends Record<string, AtomForm>>(task: string, needs: readonly AtomNeed[], forms: F, provides: readonly AtomNeed[] = []): Atom<F> {
  return defineAtom({ id: task, script: "server-task", resource: "server", timeoutMs: SERVER_TASK_TIMEOUT_MS, needs, provides }, forms);
}

/** A task that takes `--dry-run` (the server rolls back what it would write): `run` and `dry`. */
const taskRunDry = (polls: readonly Poll[], task: string, label: string): RunDry => ({
  run: form(polls, label, task),
  dry: form(polls, dryLabel(label), task, "--dry-run"),
});

export const ATOMS = {
  // Mail fetchers
  // The monthly PDFs and the BCI statement land in `cfraser/inbox/`; the boletas in the grocery stage the inbox pipeline reads.
  santanderDocs: mailFetcher("santander-docs", "fetch:santander-docs", MAILED, "Santander e-mail documents", ["mail-staged"]),
  liderStatements: mailFetcher("lider-statements", "fetch:lider-statements", MAILED, "Lider statement e-mail", ["mail-staged"]),
  liderBoletas: mailFetcher("lider-boletas", "fetch:lider-boletas", MAILED, "Lider boletas", ["mail-staged"]),
  fintualDocs: mailFetcher("fintual-docs", "fetch:fintual-docs", MAILED, "Fintual Acciones documents", ["fintual-docs"]),
  /** The certificado of the funds, mailed when the person asks for it in the app. */
  fintualCertificadoMail: mailFetcher("fintual-certificado", "fetch:fintual-certificado", MAILED, "Fintual certificado e-mail", ["fintual-certificado"]),
  appleMailFetch: mailFetcher("apple-mail-fetch", "fetch:apple-mail", MAILED, "Apple receipts e-mail", ["apple-mail"]),
  afcCartolas: mailFetcher("afc-cartolas", "fetch:afc-cartolas", DAILY, "AFC cartolas e-mail", ["cartola-mail"]),
  bukPayslipMails: mailFetcher("buk-payslip-mails", "fetch:buk-payslip-mails", DAILY, "Buk payslip e-mail", ["payslip-mail", "payslips"]),

  // Broker mail: `fetch:emails` has no dry mode; `--no-mark` leaves the watermark alone (a safe re-read).
  brokerFetch: defineAtom({ id: "broker-fetch", script: "fetch:emails", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, provides: ["broker-mail"] }, {
    run: form(MAILED, "fetch broker e-mail"),
    hourlyDry: form(["mail"], "fetch broker e-mail (no-mark)", "--no-mark"),
  }),
  brokerCheck: defineAtom({ id: "broker-check", script: "check:broker-emails", resource: "server", needs: ["broker-mail"] }, {
    run: form(DAILY, "broker e-mail check"),
    dry: form(DAILY, dryLabel("broker e-mail check")),
  }),

  // Bank sessions
  // The session stages the card feed and the USD capture, and drops the checking xlsx in `cfraser/inbox/`.
  santanderSession: defineAtom({ id: "santander-session", script: "fetch:santander", source: "santander", resource: "santander-session", timeoutMs: BANK_SESSION_TIMEOUT_MS, provides: ["santander-session", "checking-xlsx"] }, {
    balancePoll: form(HOURLY, "Santander balance poll", "--balance-poll"),
    // The daily session runs once a day at a fixed time: never held back by a poll before it (`--min-interval=0`).
    full: form(DAILY, "fetch Santander", "--min-interval=0"),
  }),
  santanderMovements: defineAtom({ id: "santander-movements", script: "import:santander-movements", source: "santander", resource: "server", needs: ["santander-session"], provides: ["card-lines"] }, {
    balancePoll: form(HOURLY, "Santander movements (balance poll)"),
    run: form(DAILY, "Santander movements"),
    dry: form(DAILY, dryLabel("Santander movements"), "--dry-run"),
  }),
  checkingUsdMovements: defineAtom({ id: "checking-usd-movements", script: "import:checking-usd-movements", source: "santander", resource: "server", needs: ["santander-session"], provides: ["checking-lines"] }, {
    balancePoll: form(HOURLY, "Santander USD movements (balance poll)"),
    run: form(DAILY, "Santander USD movements"),
    dry: form(DAILY, dryLabel("Santander USD movements"), "--dry-run"),
  }),
  // A person has to sign in (`bank-login:lider` says so), the program failed the check itself, or the login stalled on /login with nothing
  // refusing the clave: the fetcher (Python) says so by its exit status.
  liderSession: defineAtom({
    id: "lider-session",
    script: "fetch:lider-bci",
    source: "lider",
    resource: "lider-session",
    timeoutMs: BANK_SESSION_TIMEOUT_MS,
    provides: ["lider-listing"],
    exitClasses: {
      [LIDER_HAND_CHECK_EXIT_CODE]: { class: "needs_owner", kind: "login_challenge" },
      [LIDER_TURNSTILE_EXIT_CODE]: { class: "transient", kind: "challenge_token" },
      [LIDER_LOGIN_STALL_EXIT_CODE]: { class: "transient", kind: "timeout" },
      [PROGRAM_MISSING_EXIT_CODE]: { class: "needs_owner", kind: "not_installed" },
    },
    exitProblems: {
      [PROGRAM_MISSING_EXIT_CODE]: `The reader of Lider BCI's site is not installed. Run this once, in the nw-tracker folder: ${LIDER_READER_BUILD_COMMAND}`,
    },
    latchedExitCode: LIDER_HAND_CHECK_EXIT_CODE,
  }, {
    hourly: form(HOURLY, "fetch Lider BCI (hourly)"),
    // Where the program passes the check, the daily poll retries past a failed one; elsewhere the flag does nothing.
    daily: form(DAILY, "fetch Lider BCI", "--retry-turnstile"),
  }),
  liderMovements: defineAtom({ id: "lider-movements", script: "import:lider-movements", source: "lider", resource: "server", needs: ["lider-listing"], provides: ["card-lines"] }, {
    hourly: form(HOURLY, "Lider BCI movements (hourly)"),
    daily: form(DAILY, "Lider BCI movements"),
    dry: form(DAILY, dryLabel("Lider BCI movements"), "--dry-run"),
  }),

  // The inbox pipeline: one molecule holding the inbox folder (an unplaced document, a refused cartola
  // or a withheld statement fails it at the end; a broken step stops it at once).
  inbox: defineAtom(
    {
      id: "inbox-pipeline",
      script: "import:cfraser-inbox",
      resource: "inbox",
      timeoutMs: INBOX_PIPELINE_TIMEOUT_MS,
      needs: ["mail-staged", "checking-xlsx"],
      // Statements, cartolas, the checking xlsx and the payment receipts it imports.
      provides: ["card-lines", "checking-lines"],
    },
    {
    run: form(ALL, "inbox pipeline"),
    dry: form(DAILY, dryLabel("inbox pipeline"), "--dry-run"),
    }
  ),

  // Server checks and tasks
  // Turns a checking card-payment debit and the card's evidence into one transfer: it rewrites checking lines.
  ccPaymentMirrors: serverTaskAtom(
    "cc_payment_mirrors",
    ["card-lines", "checking-lines"],
    {
      balancePoll: form(HOURLY, "Convert CC payment mirrors (balance poll)", "cc_payment_mirrors"),
      ...taskRunDry(DAILY, "cc_payment_mirrors", "Convert CC payment mirrors after card feed"),
      // The payment line of a close only the statement JSON brings.
      afterStatements: form(DAILY, "Convert CC payment mirrors after statements", "cc_payment_mirrors"),
    },
    ["checking-lines"]
  ),
  contribucionesBills: serverTaskAtom("contribuciones_bills", ["card-lines"], {
    balancePoll: form(HOURLY, "Contribuciones bills (balance poll)", "contribuciones_bills"),
    lider: form(HOURLY, "Contribuciones bills (Lider BCI)", "contribuciones_bills"),
    ...taskRunDry(DAILY, "contribuciones_bills", "Contribuciones bills from Tesorería payments"),
  }),
  ccBankCupoCheck: serverTaskAtom("cc_bank_cupo_check", ["card-lines"], {
    balancePoll: form(HOURLY, "CC bank cupo check (balance poll)", "cc_bank_cupo_check", "--recheck=santander"),
    lider: form(HOURLY, "CC bank cupo check (Lider BCI)", "cc_bank_cupo_check"),
    run: form(DAILY, "CC bank cupo check", "cc_bank_cupo_check"),
  }),
  /** The mortgage cuota in the ledger against the card line that paid it: either side waiting past its deadline fails. */
  mortgageCardMatch: serverTaskAtom("mortgage_card_match_check", ["card-lines"], {
    run: form(DAILY, "Mortgage card match check", "mortgage_card_match_check"),
  }),
  /** Units never below zero, the checking anchor the cartolas derive, links that resolve: findings notify, the step passes. */
  ledgerIntegrity: serverTaskAtom("ledger_integrity_check", ["broker-movements", "checking-lines", "card-lines"], taskRunDry(DAILY, "ledger_integrity_check", "Ledger integrity check")),
  /** The pairers' work over what is stored, whether or not a mail was sent (wave 3). */
  transferNoticesSettle: serverTaskAtom("transfer_notices_settle", ["checking-lines", "transfer-notices"], taskRunDry(ALL, "transfer_notices_settle", "Pair transfer notices"), ["checking-lines"]),
  incomingWiresSettle: serverTaskAtom("incoming_wires_settle", ["checking-lines", "transfer-notices"], taskRunDry(ALL, "incoming_wires_settle", "Book incoming wires")),
  termDepositsSettle: serverTaskAtom("term_deposits_settle", ["checking-lines"], taskRunDry(ALL, "term_deposits_settle", "Mark term deposits")),
  utilityBillsSettle: serverTaskAtom("utility_bills_settle", ["card-lines", "checking-lines", "utility-bills"], {
    // The hourly poll never raises the overdue alarm (it is time-driven: the daily poll's).
    hourly: form(["hourly", "mail"], "Follow utility bills", "utility_bills_settle", "--no-alarms"),
    hourlyDry: form(["hourly", "mail"], dryLabel("Follow utility bills"), "utility_bills_settle", "--no-alarms", "--dry-run"),
    daily: form(DAILY, "Follow utility bills", "utility_bills_settle"),
    dailyDry: form(DAILY, dryLabel("Follow utility bills"), "utility_bills_settle", "--dry-run"),
  }),

  // Mail pairers (fetch and send in one command)
  // A send that settles also writes movements from mail (checking lines).
  transferMails: defineAtom(
    { id: "transfer-mails", script: "import:transfer-mails", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, needs: ["checking-lines"], provides: ["transfer-notices", "checking-lines"] },
    runDry(MAILED, "Transfer mails")
  ),
  paymentReceiptMails: defineAtom({ id: "payment-receipt-mails", script: "import:payment-receipt-mails", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, needs: ["card-lines"] }, runDry(MAILED, "Payment receipt mails")),
  shipmentMails: defineAtom({ id: "shipment-mails", script: "import:shipment-mails", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, provides: ["shipment-mails"] }, runDry(MAILED, "Shipment check")),
  trackShipments: defineAtom({ id: "track-shipments", script: "track:shipments", resource: "http", needs: ["shipment-mails"] }, runDry(BOTH, "Track shipments")),
  utilityBills: defineAtom(
    { id: "utility-bills", script: "import:utility-bills", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, needs: ["card-lines", "checking-lines"], provides: ["utility-bills"] },
    runDry(MAILED, "Utility bill mails")
  ),
  // A receipt plants its cuota's charge on the card.
  metlifeReceipts: defineAtom(
    { id: "metlife-receipts", script: "import:metlife-receipts", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, needs: ["card-lines"], provides: ["metlife-receipts", "card-lines"] },
    runDry(MAILED, "MetLife receipts")
  ),
  /** What a lender says a prepayment would cost: stored, and matched to a bank debit by the server. */
  mortgageSimulations: defineAtom(
    { id: "mortgage-simulations", script: "import:mortgage-simulations", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS },
    runDry(MAILED, "Prepayment simulation mails")
  ),
  termDepositMails: defineAtom({ id: "term-deposit-mails", script: "import:term-deposits", resource: "gmail", timeoutMs: MAIL_STEP_TIMEOUT_MS, needs: ["checking-lines"] }, runDry(MAILED, "Term deposit receipts")),
  /** Apple's mails, once the card lines they explain are in. Not a time-limited step: the default limit applies. */
  appleMailImport: defineAtom({ id: "apple-mail-import", script: "import:apple-mail", resource: "gmail", needs: ["apple-mail", "card-lines"] }, {
    run: form(MAILED, "Apple receipts"),
    dry: form(DAILY, dryLabel("Apple receipts"), "--dry-run"),
  }),
  /** MetLife's portal (an e-mailed login code), after the receipts: `<mode>` is `quote` or `posted`. */
  metlifeRead: defineAtom({ id: "metlife-read", script: "fetch:metlife", source: "metlife", resource: "portal:metlife", timeoutMs: PORTAL_STEP_TIMEOUT_MS, needs: ["metlife-receipts"] }, {
    quote: form(BOTH, "MetLife read (quote)", "--read"),
    quoteDry: form(BOTH, dryLabel("MetLife read (quote)"), "--read", "--dry-run"),
    posted: form(ALL, "MetLife read (posted)", "--read"),
    postedDry: form(ALL, dryLabel("MetLife read (posted)"), "--read", "--dry-run"),
  }),

  // Broker and wallet imports
  // The Fintual reads hold a browser's lock: one that finds its session ended signs in again, in a Chrome window.
  /** Fintual's own names for its holdings, before its mail. Where nobody signed in the command passes having done nothing, and says why. */
  fintualPositions: defineAtom({ id: "fintual-positions", script: "import:fintual-positions", source: "fintual", resource: "portal:fintual" }, applyDry(MAILED, "Fintual positions", DAILY)),
  // A deposit mail books checking → broker (a bank debit already on file is left for a person).
  fintualEmails: defineAtom(
    { id: "fintual-emails", script: "import:fintual-emails", resource: "server", needs: ["broker-mail", "fintual-catalog", "checking-lines"], provides: ["checking-lines", "broker-movements"] },
    applyDry(MAILED, "Fintual e-mail movements", DAILY)
  ),
  racionalEmails: defineAtom(
    { id: "racional-emails", script: "import:racional-emails", resource: "server", needs: ["broker-mail", "checking-lines"], provides: ["checking-lines", "broker-movements"] },
    applyDry(MAILED, "Racional e-mail movements", DAILY)
  ),
  /**
   * The goals and their whole ledger, from the certificado installed: after the mails, whose rows it
   * completes, and before a read of the goals. With none there it says so, and asks for one where mails name goals.
   */
  fintualCertificado: defineAtom(
    { id: "fintual-certificado-import", script: "import:fintual-cert", resource: "server", needs: ["fintual-certificado", "broker-movements"] },
    { apply: form(MAILED, "Fintual certificado (apply)", "--automatic", "--apply"), dry: form(DAILY, dryLabel("Fintual certificado"), "--automatic") }
  ),
  // Pairs each printed dividend with the dividend movement a Fintual mail booked.
  fintualAcciones: defineAtom({ id: "fintual-acciones", script: "import:fintual-acciones", resource: "server", needs: ["fintual-docs", "broker-movements"] }, applyDry(MAILED, "Fintual Acciones dividend breakdowns")),
  /**
   * A broker's DJ 1929 file the server could not take yet (no dólar observado on file): sent again
   * each night while one is recorded as waiting, and nothing otherwise. No run imports a new file.
   */
  dj1929Waiting: defineAtom(
    { id: "dj1929-broker-files", script: "import:dj1929-broker-files", resource: "server" },
    { apply: form(DAILY, "DJ 1929 broker files waiting (apply)", "--apply", "--waiting") }
  ),
  /** Buda's history, when a person put its files under `cfraser/buda/`: sent whole each night, for what is not on file yet. */
  budaHistory: defineAtom({ id: "buda-history", script: "import:buda-history", resource: "server" }, applyDry(DAILY, "Buda history")),
  /** The same history from Buda's API, with a read-only key; it passes with nothing to do where none is stored. */
  budaApi: defineAtom({ id: "buda-api", script: "fetch:buda", source: "buda", resource: "portal:buda", timeoutMs: PORTAL_STEP_TIMEOUT_MS }, {
    ...applyDry(DAILY, "Buda API"),
    apply: form(DAILY, "Buda API (apply)", "--apply", "--scheduled"),
  }),
  /**
   * The Fintual dollar wallet's cash interest, which no mail announces (one /gql request), then its
   * balance and shares held to the ledger. The mail poll runs it after a broker mail's import, so a
   * movement the mail did not book shows as a difference minutes after the mail.
   */
  fintualWallet: defineAtom({ id: "fintual-wallet", script: "import:fintual-wallet", source: "fintual", resource: "portal:fintual", needs: ["broker-movements"] }, applyDry(ALL, "Fintual wallet interest", HOURLY)),
  /**
   * The goals and what each is worth. Its failures are the server's `sync:fintual` and `fintual-login`
   * (`server/src/fintualGoalsRead.ts`), which know how long it may go unread: no badge of the run's own.
   */
  fintualGoals: defineAtom({ id: "fintual-goals", script: "import:fintual-goals", source: "fintual", resource: "portal:fintual", failure: "log" }, {
    apply: form(DAILY, FINTUAL_GOALS_STEP_LABEL, "--apply"),
    dry: form(DAILY, dryLabel("Fintual goals")),
  }),
  // Twice a portal step's bound: about monthly the crawl also walks the whole catalog (~2 000 searches).
  racionalFetch: defineAtom({ id: "racional-fetch", script: "fetch:racional", source: "racional", resource: "portal:racional", timeoutMs: 2 * PORTAL_STEP_TIMEOUT_MS, needs: ["broker-mail"], provides: ["racional-read"] }, {
    run: form(MAILED, "fetch Racional"),
  }),
  racionalMovements: defineAtom({ id: "racional-movements", script: "import:racional-movements", source: "racional", resource: "server", needs: ["racional-read", "broker-movements"] }, applyDry(MAILED, "Racional movements", DAILY)),

  // Portals
  afpUno: defineAtom({ id: "afp-uno", script: "fetch:afp-uno", source: "afp-uno", resource: "portal:afp-uno", timeoutMs: PORTAL_STEP_TIMEOUT_MS }, {
    apply: form(DAILY, "AFP UNO (apply)", "--apply"),
  }),
  /** Extra arguments after the form's: `--expect=<period>`, `--overdue`. */
  afc: defineAtom({ id: "afc", script: "fetch:afc", source: "afc", resource: "portal:afc", timeoutMs: PORTAL_STEP_TIMEOUT_MS, needs: ["cartola-mail"] }, {
    apply: form(DAILY, "AFC (apply)", "--apply"),
  }),
  /** The mailed cartolas alone, where the AFC's site is not signed in to: no source, so the mail switch's. */
  afcMailedCartolas: defineAtom({ id: "afc-mailed-cartolas", script: "import:afc-cartolas", resource: "server", needs: ["cartola-mail"] }, {
    apply: form(DAILY, "AFC mailed cartolas (apply)", "--apply"),
  }),
  /**
   * The bank's «cuotas sin interés en todo» page, read in a real Chrome window of its own profile
   * (docs/history/santander-promos-calendar-plan.md). A failure is logged, never badged: the calendar is the surface.
   * The page needs no sign-in, but its promotions are of the bank's cards: it follows the bank's switch.
   * Its label is the contracts' (the server finds the last read of the page by it).
   */
  santanderPromos: defineAtom({ id: "santander-promos", script: "fetch:santander-promos", source: "santander", resource: "portal:santander-promos", timeoutMs: PORTAL_STEP_TIMEOUT_MS, failure: "log" }, runDry(HOURLY, SANTANDER_PROMOS_STEP_LABEL)),
  /** The holiday calendars: the libraries read at most weekly, feriados.cl checked monthly (docs/holiday-calendars-plan.md). */
  holidayCalendars: defineAtom({ id: "holiday-calendars", script: "fetch:holiday-calendars", resource: "server" }, runDry(DAILY, "Holiday calendars")),
  /** The exchanges' sessions, read at most weekly, after the holidays the server holds the NYSE's closed days to (`holidays/sessionsMain.ts`). */
  marketSessions: defineAtom({ id: "market-sessions", script: "fetch:market-sessions", resource: "server" }, runDry(DAILY, "Market sessions")),
  /** Fintual's whole asset catalog, read at most every 28 days: the names a broker mail resolves by when no positions read has them (`fintual/catalogMain.ts`). */
  fintualCatalog: defineAtom({ id: "fintual-catalog", script: "fetch:fintual-catalog", source: "fintual", resource: "portal:fintual", provides: ["fintual-catalog"] }, runDry(DAILY, "Fintual catalog")),
  /** Who issues each US-listed security, from the SEC's EDGAR (at most 3 000 records a run, ~7 min). */
  secIssuers: defineAtom({ id: "sec-issuers", script: "fetch:sec-issuers", resource: "http" }, runDry(DAILY, "SEC issuers")),
  /**
   * The newest database snapshot, encrypted, kept in a Gmail label (docs/verification-layers-plan.md,
   * wave 7): xz -9e of ~100 MB takes minutes on the home server, so the default limit.
   */
  dbBackupMail: defineAtom({ id: "db-backup-mail", script: "backup:db-mail", resource: "gmail" }, runDry(DAILY, "Database backup mail")),
  /** The off-machine copy of `cfraser/` into Google Drive (weekly full, nightly change set; `ingest/src/backup/cfraserBackupMain.ts`). Default limit: a full packs and uploads ~130 MB. */
  cfraserBackup: defineAtom({ id: "cfraser-backup", script: "backup:cfraser", resource: "http" }, runDry(DAILY, "cfraser backup")),
  /** Extra argument after the form's: `--unless-read=<period>`. */
  bukPayslips: defineAtom({ id: "buk-payslips", script: "fetch:buk-payslips", source: "buk", resource: "portal:buk", timeoutMs: PORTAL_STEP_TIMEOUT_MS, needs: ["payslip-mail"], provides: ["payslips"] }, {
    run: form(DAILY, "fetch Buk payslips"),
  }),
  parsePayslips: defineAtom({ id: "parse-payslips", script: "parse:payroll-liquidaciones", resource: "server", needs: ["payslips"] }, { run: form(DAILY, "parse payslips") }),
  /** The months' legal parameters the payslip checks read (Previred; only new months are fetched). */
  previredIndicators: defineAtom({ id: "previred-indicators", script: "import:previred-indicators", resource: "http" }, { run: form(DAILY, "payroll parameters") }),
  /** Not strict: an unpaired payslip is the normal state until the month's cartola arrives. */
  importPayslips: defineAtom({ id: "import-payslips", script: "import:payroll-liquidaciones", resource: "server", needs: ["payslips", "checking-lines"] }, {
    run: form(DAILY, "import payslips", "--no-strict"),
  }),

  // Closing: the statement JSON cross-check, and the facturaciones no PDF owns (report only in a dry run)
  santanderStatements: defineAtom({ id: "santander-statements", script: "import:santander-statements", source: "santander", resource: "server", needs: ["santander-session"], provides: ["card-lines"] }, {
    apply: form(DAILY, "Santander statements (apply)", "--apply"),
    report: form(DAILY, "Santander statements (report only)"),
  }),
} as const;

/** Every atom, for the registry's tests and the lanes. */
export const ALL_ATOMS: readonly Atom[] = Object.values(ATOMS);

// -- Running an atom ----------------------------------------------------------------------------

/** The command of an atom's form, with arguments a gate adds (`--expect=<period>`) after the form's. */
export function atomCommand<F extends Record<string, AtomForm>, K extends keyof F & string>(atom: Atom<F>, formName: K, ...extra: string[]): IngestCommand {
  return {
    script: atom.script,
    args: [...atom.forms[formName]!.args, ...extra],
    timeoutMs: atom.timeoutMs,
    resource: atom.resource,
    ...(atom.failure ? { failure: atom.failure } : {}),
    ...(atom.exitClasses ? { exitClasses: atom.exitClasses } : {}),
    ...(atom.exitProblems ? { exitProblems: atom.exitProblems } : {}),
    ...(atom.latchedExitCode !== undefined ? { latchedExitCode: atom.latchedExitCode } : {}),
  };
}

/** Leave an atom's step out on purpose (`StepRunner.skip`), under the label its form records. */
export function skipAtom<F extends Record<string, AtomForm>, K extends keyof F & string>(x: StepRunner, atom: Atom<F>, formName: K, reason: string): void {
  x.skip(atom.forms[formName]!.label, reason);
}

/** The switched-off source that leaves an atom's steps out (its own, or the mail when it holds Gmail), or null. */
function atomOffSource(atom: Pick<Atom, "source" | "resource">): SourceId | null {
  if (atom.source && sourceSwitchedOff(atom.source) !== null) return atom.source;
  return atom.resource === "gmail" && sourceSwitchedOff("mail") !== null ? "mail" : null;
}

/** Why an atom's steps are left out by the setup's switches (its source's, and the mail's when it holds Gmail), or null. */
export function atomSwitchedOff(atom: Pick<Atom, "source" | "resource">): string | null {
  const source = atomOffSource(atom);
  return source === null ? null : sourceSwitchedOff(source);
}

/** Leave a switched-off atom's step out, naming the source in the run's shape. False when the atom is on. */
export function skipAtomIfSwitchedOff<F extends Record<string, AtomForm>, K extends keyof F & string>(x: StepRunner, atom: Atom<F>, formName: K): boolean {
  const source = atomOffSource(atom);
  const reason = source === null ? null : sourceSwitchedOff(source);
  if (source === null || reason === null) return false;
  x.skip(atom.forms[formName]!.label, reason, source);
  return true;
}

/**
 * Run one atom as a step under its form's label. An atom whose source is switched off is not
 * started: it is a skip with that reason, and the outcome says `skipped`, with an empty result, so a
 * gate that reads what the step staged or wrote finds nothing.
 */
export async function runAtom<F extends Record<string, AtomForm>, K extends keyof F & string>(
  x: StepRunner,
  atom: Atom<F>,
  formName: K,
  ...extra: string[]
): Promise<StepOutcome> {
  const label = atom.forms[formName]!.label;
  const off = atomSwitchedOff(atom);
  if (off !== null) {
    skipAtomIfSwitchedOff(x, atom, formName);
    return { ok: true, code: 0, timedOut: false, result: {}, record: { label, ok: true, seconds: 0 }, skipped: off };
  }
  return x.step(label, atomCommand(atom, formName, ...extra));
}
