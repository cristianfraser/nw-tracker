import type { IngestPollKind, IngestRunStage } from "./runs.js";

/**
 * The polls' unit tables (docs/ingest-polls-plan.md, «Parallel lanes»): for each poll, the units it
 * declares in the order the runner declares them, each with the name it is shown under (stored
 * English, like the step labels), its stage and the units it waits for (`after`).
 *
 * The runners (`ingest/src/runner/sourcesPoll.ts`, `mailPoll.ts`) keep their own `plan.unit(id,
 * after, run)` declarations, and `LanePlan.unit` throws when one differs from its entry here (id
 * unknown, or `after` not the same set), so the table cannot drift from the runners. The demo's
 * generated runs (`server/src/demoData/ingestHistory.ts`) read the same tables.
 */
export type RunUnitDescription = { label: string; stage: IngestRunStage; after: readonly string[] };

/** The sources poll's two profiles: `full` in the daily slot (`nightly` runs), `regular` in every other :30 slot (`hourly` runs). */
export type SourcesPollProfile = "full" | "regular";

/** A unit of the sources poll: its name and stage, and for each profile it runs in, the units it waits for there. */
type SourcesPollUnit = { label: string; stage: IngestRunStage } & { [P in SourcesPollProfile]?: readonly string[] };

/** Every unit of the full profile but the close: what the statement JSON cross-check waits for. */
const FULL_BEFORE_CLOSE = [
  "santander-session",
  "mail",
  "inbox",
  "santander-imports",
  "lider-fetch",
  "lider-import",
  "card-checks",
  "transfers",
  "payment-receipts",
  "utility-bills",
  "shipments",
  "metlife",
  "apple",
  "broker-fetch",
  "fintual-catalog",
  "broker-imports",
  "fintual-goals",
  "racional",
  "afp-uno",
  "afc",
  "payslips",
  "holiday-calendars",
  "sec-issuers",
  "db-backup-mail",
] as const;

/**
 * The sources poll's units (`ingest/src/runner/sourcesPoll.ts`), one table for both profiles, in
 * declared order — the order the steps run with lanes off and the order the report lists them. A
 * unit names the profiles it runs in, each with the units it waits for there; a unit in both
 * profiles is one unit (one id, one name), whose body may still read the profile. The columns of the
 * barrier diagram in `sourcesPoll.ts` are the stages (`lanes.test.ts` holds every unit's stage at or
 * after the stages of the units it waits for). A new unit is a row here and a declaration there.
 */
export const SOURCES_POLL_UNITS = {
  "santander-session": { label: "Santander session", stage: "start", full: [] },
  santander: { label: "Santander balance poll", stage: "start", regular: [] },
  mail: { label: "Mail fetchers", stage: "start", full: [] },
  inbox: { label: "Inbox pipeline", stage: "feeds", full: ["santander-session", "mail"] },
  "santander-imports": { label: "Santander imports", stage: "feeds", full: ["inbox"] },
  "lider-fetch": { label: "Lider BCI session", stage: "start", full: [], regular: [] },
  "lider-import": { label: "Lider BCI import", stage: "feeds", full: ["lider-fetch", "santander-imports"], regular: ["lider-fetch", "santander"] },
  imports: { label: "Imports", stage: "feeds", regular: ["santander", "lider-import"] },
  "card-checks": { label: "Card checks", stage: "feeds", full: ["lider-import"] },
  transfers: { label: "Transfers", stage: "settle", full: ["card-checks"], regular: ["imports"] },
  "payment-receipts": { label: "Payment receipts", stage: "settle", full: ["card-checks"] },
  "utility-bills": { label: "Utility bills", stage: "settle", full: ["transfers"], regular: ["transfers"] },
  shipments: { label: "Shipments", stage: "start", full: [], regular: [] },
  metlife: { label: "MetLife", stage: "settle", full: ["card-checks"] },
  apple: { label: "Apple", stage: "settle", full: ["metlife"] },
  "metlife-read": { label: "MetLife portal", stage: "settle", regular: ["imports"] },
  "fintual-wallet": { label: "Fintual wallet", stage: "settle", regular: ["imports"] },
  "broker-fetch": { label: "Broker mail", stage: "start", full: [] },
  // Before the broker imports: a mail names a fund the account does not hold by the catalog's name for it.
  "fintual-catalog": { label: "Fintual catalog", stage: "start", full: [] },
  "broker-imports": { label: "Broker imports", stage: "brokers", full: ["broker-fetch", "fintual-catalog", "transfers"] },
  // The server also asks for this unit alone, on the goals' evening schedule (`fintualGoalsReadRequest.ts`).
  "fintual-goals": { label: "Fintual goals", stage: "brokers", full: ["broker-imports"] },
  racional: { label: "Racional", stage: "brokers", full: ["broker-imports"] },
  "afp-uno": { label: "AFP UNO", stage: "start", full: [] },
  afc: { label: "AFC", stage: "brokers", full: ["mail", "racional"] },
  payslips: { label: "Payslips", stage: "brokers", full: ["mail", "afc"] },
  "holiday-calendars": { label: "Holiday calendars", stage: "close", full: [] },
  "sec-issuers": { label: "SEC issuers", stage: "close", full: [] },
  "db-backup-mail": { label: "Database backup mail", stage: "close", full: [] },
  // After both bank sessions: its own Chrome never launches beside theirs, whatever the browser locks.
  "santander-promos": { label: "Santander promotions", stage: "start", regular: ["santander", "lider-fetch"] },
  "statement-json": { label: "Statement JSON", stage: "close", full: FULL_BEFORE_CLOSE },
  // What a facturación only the statement JSON brings changes: its payments paired, the banks' cupos judged.
  "statement-checks": { label: "Checks after the statements", stage: "close", full: ["statement-json"] },
  // The ledger's invariants over what the run wrote (units, checking anchors, links).
  "ledger-integrity": { label: "Ledger integrity", stage: "close", full: ["statement-checks"] },
  // Last: nothing else writes under cfraser/ once every other unit settled.
  "cfraser-backup": { label: "cfraser backup", stage: "close", full: ["statement-json"] },
} as const satisfies Record<string, SourcesPollUnit>;

/** The sources poll's unit ids. */
export type SourcesPollUnitId = keyof typeof SOURCES_POLL_UNITS;

/** One profile's units, in declared order: the unit table the runner and the server read for that run kind. */
export function sourcesPollUnits(profile: SourcesPollProfile): Readonly<Record<string, RunUnitDescription>> {
  const out: Record<string, RunUnitDescription> = {};
  for (const [id, u] of Object.entries(SOURCES_POLL_UNITS) as [string, SourcesPollUnit][]) {
    const after = u[profile];
    if (after !== undefined) out[id] = { label: u.label, stage: u.stage, after };
  }
  return out;
}

/** The full profile's units (the daily slot, `nightly` runs). */
export const DAILY_POLL_UNITS = sourcesPollUnits("full");

/** The regular profile's units (every other :30 slot, `hourly` runs). The mail commands are the mail poll's. */
export const HOURLY_POLL_UNITS = sourcesPollUnits("regular");

/**
 * The mail poll's units (see `SOURCES_POLL_UNITS`): the mail commands, each run only when the probe
 * says it is due, and what their mail feeds the same run.
 */
export const MAIL_POLL_UNITS = {
  mail: { label: "Mail fetchers", stage: "start", after: [] },
  imports: { label: "Imports", stage: "feeds", after: ["mail"] },
  transfers: { label: "Transfers", stage: "settle", after: ["imports"] },
  "utility-bills": { label: "Utility bills", stage: "settle", after: ["transfers"] },
  "metlife-receipts": { label: "MetLife receipts", stage: "settle", after: ["imports"] },
  "metlife-read": { label: "MetLife portal", stage: "settle", after: ["metlife-receipts"] },
  // After the MetLife receipts, which plant card lines a receipt may explain.
  "payment-receipts": { label: "Payment receipts", stage: "settle", after: ["metlife-receipts"] },
  shipments: { label: "Shipments", stage: "start", after: [] },
  // The crawl the Racional mail import asked for (a dividend or trade mail is a nudge).
  racional: { label: "Racional", stage: "settle", after: ["imports"] },
  // Fintual's cash and shares held to the ledger right after a broker mail's import.
  "fintual-wallet": { label: "Fintual wallet", stage: "settle", after: ["imports"] },
} as const satisfies Record<string, RunUnitDescription>;

/** Units the hourly poll ran before the mail poll took them (`MAIL_POLL_UNITS`): stored hourly rows and conditions may name them. */
export const HOURLY_UNITS_MOVED_TO_MAIL = ["mail", "metlife-receipts", "racional"] as const;

/** Each poll's unit table. */
export const POLL_UNITS: Readonly<Record<IngestPollKind, Readonly<Record<string, RunUnitDescription>>>> = {
  nightly: DAILY_POLL_UNITS,
  hourly: HOURLY_POLL_UNITS,
  mail: MAIL_POLL_UNITS,
};

/**
 * Step labels that judge less in some polls than in the others (the same work asked with fewer
 * alarms), with those polls. Everywhere else one label is one check, whichever poll runs it.
 */
export const LABELS_JUDGING_LESS: Readonly<Record<string, readonly IngestPollKind[]>> = {
  // `--no-alarms`: only the full run fails on an overdue bill.
  "Follow utility bills": ["hourly", "mail"],
};

/**
 * The mail steps that read a new mailbox's whole history (`first_read` in their report), by label: the
 * daily poll runs every one. The count of a first read knows by them what no run has read yet
 * (`server/src/mailFirstRead.ts`); `atoms.test.ts` holds the list to the registry.
 */
export const MAIL_HISTORY_STEP_LABELS = [
  "Santander e-mail documents",
  "Lider statement e-mail",
  "Lider boletas",
  "Fintual Acciones documents",
  "Fintual certificado e-mail",
  "Apple receipts e-mail",
  "AFC cartolas e-mail",
  "Buk payslip e-mail",
  "fetch broker e-mail",
  "Transfer mails",
  "Payment receipt mails",
  "Shipment check",
  "Utility bill mails",
  "MetLife receipts",
  "Prepayment simulation mails",
  "Term deposit receipts",
] as const;

/** Whether a step's pass in one poll says that its failure in another is over. */
export function stepPassCovers(label: string, passedIn: IngestPollKind, failedIn: IngestPollKind): boolean {
  const less = Object.hasOwn(LABELS_JUDGING_LESS, label) ? LABELS_JUDGING_LESS[label] ?? [] : [];
  return !less.includes(passedIn) || less.includes(failedIn);
}

/** The sources poll's profile of a run kind: the daily slot's `nightly` runs are `full`, the other slots' `hourly` runs `regular`. */
export function sourcesPollProfile(kind: Exclude<IngestPollKind, "mail">): SourcesPollProfile {
  return kind === "nightly" ? "full" : "regular";
}
