import type { IngestPollKind, IngestRunStage } from "./runs.js";

/**
 * The polls' unit tables (docs/ingest-polls-plan.md, «Parallel lanes»): for each poll, the units it
 * declares in the order the runner declares them, each with the name it is shown under (stored
 * English, like the step labels), its stage and the units it waits for (`after`).
 *
 * The runners (`ingest/src/runner/dailyPoll.ts`, `hourlyPoll.ts`) keep their own `plan.unit(id,
 * after, run)` declarations, and `LanePlan.unit` throws when one differs from its entry here (id
 * unknown, or `after` not the same set), so the table cannot drift from the runners. The demo's
 * generated runs (`server/src/demoData/ingestHistory.ts`) read the same tables.
 */
export type RunUnitDescription = { label: string; stage: IngestRunStage; after: readonly string[] };

/**
 * The daily poll's units, in declared order — the order the steps run with lanes off. The columns
 * of the barrier diagram in `dailyPoll.ts` are the stages (`lanes.test.ts` holds every unit's
 * stage at or after the stages of the units it waits for).
 */
export const DAILY_POLL_UNITS = {
  "santander-session": { label: "Santander session", stage: "start", after: [] },
  mail: { label: "Mail fetchers", stage: "start", after: [] },
  inbox: { label: "Inbox pipeline", stage: "feeds", after: ["santander-session", "mail"] },
  "santander-imports": { label: "Santander imports", stage: "feeds", after: ["inbox"] },
  "lider-fetch": { label: "Lider BCI session", stage: "start", after: [] },
  "lider-import": { label: "Lider BCI import", stage: "feeds", after: ["lider-fetch", "santander-imports"] },
  "card-checks": { label: "Card checks", stage: "feeds", after: ["lider-import"] },
  transfers: { label: "Transfers", stage: "settle", after: ["card-checks"] },
  "payment-receipts": { label: "Payment receipts", stage: "settle", after: ["card-checks"] },
  shipments: { label: "Shipments", stage: "start", after: [] },
  "utility-bills": { label: "Utility bills", stage: "settle", after: ["transfers"] },
  metlife: { label: "MetLife", stage: "settle", after: ["card-checks"] },
  apple: { label: "Apple", stage: "settle", after: ["metlife"] },
  "broker-fetch": { label: "Broker mail", stage: "start", after: [] },
  "broker-imports": { label: "Broker imports", stage: "brokers", after: ["broker-fetch", "transfers"] },
  racional: { label: "Racional", stage: "brokers", after: ["broker-imports"] },
  "afp-uno": { label: "AFP UNO", stage: "start", after: [] },
  afc: { label: "AFC", stage: "brokers", after: ["mail", "racional"] },
  payslips: { label: "Payslips", stage: "brokers", after: ["mail", "afc"] },
  "holiday-calendars": { label: "Holiday calendars", stage: "close", after: [] },
  "db-backup-mail": { label: "Database backup mail", stage: "close", after: [] },
  "statement-json": {
    label: "Statement JSON",
    stage: "close",
    after: [
      "santander-session",
      "mail",
      "inbox",
      "santander-imports",
      "lider-fetch",
      "lider-import",
      "card-checks",
      "transfers",
      "payment-receipts",
      "shipments",
      "utility-bills",
      "metlife",
      "apple",
      "broker-fetch",
      "broker-imports",
      "racional",
      "afp-uno",
      "holiday-calendars",
      "db-backup-mail",
      "afc",
      "payslips",
    ],
  },
  // The ledger's invariants over what the run wrote (units, checking anchors, links).
  "ledger-integrity": { label: "Ledger integrity", stage: "close", after: ["statement-json"] },
  // Last: nothing else writes under cfraser/ once every other unit settled.
  "cfraser-backup": { label: "cfraser backup", stage: "close", after: ["statement-json"] },
} as const satisfies Record<string, RunUnitDescription>;

/** The hourly poll's units, in declared order (see `DAILY_POLL_UNITS`). The mail commands are the mail poll's. */
export const HOURLY_POLL_UNITS = {
  santander: { label: "Santander balance poll", stage: "start", after: [] },
  "lider-fetch": { label: "Lider BCI session", stage: "start", after: [] },
  "lider-import": { label: "Lider BCI import", stage: "feeds", after: ["lider-fetch", "santander"] },
  imports: { label: "Imports", stage: "feeds", after: ["santander", "lider-import"] },
  transfers: { label: "Transfers", stage: "settle", after: ["imports"] },
  "utility-bills": { label: "Utility bills", stage: "settle", after: ["transfers"] },
  shipments: { label: "Shipments", stage: "start", after: [] },
  "metlife-read": { label: "MetLife portal", stage: "settle", after: ["imports"] },
  "fintual-wallet": { label: "Fintual wallet", stage: "settle", after: ["imports"] },
  // After both bank sessions: its own Chrome never launches beside theirs, whatever the browser locks.
  "santander-promos": { label: "Santander promotions", stage: "start", after: ["santander", "lider-fetch"] },
} as const satisfies Record<string, RunUnitDescription>;

/**
 * The mail poll's units (see `DAILY_POLL_UNITS`): the mail commands, each run only when the probe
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
} as const satisfies Record<string, RunUnitDescription>;

/** Units the hourly poll ran before the mail poll took them (`MAIL_POLL_UNITS`): stored hourly rows and conditions may name them. */
export const HOURLY_UNITS_MOVED_TO_MAIL = ["mail", "metlife-receipts", "racional"] as const;

/** Each poll's unit table. */
export const POLL_UNITS: Readonly<Record<IngestPollKind, Readonly<Record<string, RunUnitDescription>>>> = {
  nightly: DAILY_POLL_UNITS,
  hourly: HOURLY_POLL_UNITS,
  mail: MAIL_POLL_UNITS,
};
