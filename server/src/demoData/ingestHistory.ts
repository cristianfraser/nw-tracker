/**
 * The demo's ingest history (docs/history/demo-about-plan.md, step 4): what the scheduler and the ingest
 * service would have recorded while the fictional person's documents arrived, so the Activity page
 * shows the pipeline. Generated, like everything else in the demo, from the same
 * story: a nightly run in the 22:30 Chile slot every day, an hourly poll at :30 every other hour (it records an
 * app message only when it imported something — a document's mail landed that hour — or failed),
 * the nightly bank checks (card cupo and deposit balances, set to what the ledger says that night,
 * so they agree), a few rare failures that the next clean run resolves, and on the last day one
 * PDF the inbox holds with a notice (an unread finding for the Activity page's «Needs attention»).
 *
 * Written through the real writers: the job queue (enqueue, claim, complete), the run rows
 * (`markIngestRunRequested`, with `recorded_at` at the run's end), the run messages
 * (`recordIngestRunMessage`, which decides log vs notification from the runs recorded before, and
 * whose clean runs resolve the open failure notifications), the bank
 * checks (`recordBankCupoCapture`, `applyBankAccountBalances` and the nightly check task). Those
 * writers stamp the wall clock, so every row they write — and every `resolved_at` they set — is
 * re-dated to its run right after (oldest first, so «the previous run» reads are right). Every
 * message a run causes — its report, the night's bank checks — is attached to the run's job, as the
 * server attaches the real ones (`app_messages.job_id`). The demo's scheduler is off, so nothing is appended after the build: the
 * history ends with the last hourly poll of the night before `today`.
 *
 * Each run reports its shape as the real polls do (`ingest_runs.units_json`, every step tagged with
 * its unit): every unit of the real poll's table (`DAILY_POLL_UNITS` / `HOURLY_POLL_UNITS`), the
 * demo's steps under the unit that runs them and every other unit drawn skipped, so the Activity
 * page's pipeline view shows the real graph.
 *
 * Deterministic: each month draws from its own stream (`stream(seed, "<month>|ingest")`).
 */
import { sqliteUtcText } from "../sqliteUtc.js";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import fs from "node:fs";
import { DAILY_POLL_UNITS, HOURLY_POLL_UNITS, MAIL_POLL_UNITS, ingestRunShapeProblem, type IngestPollKind, type IngestRunUnit, type IngestRunUnitSkip, type RunUnitDescription } from "nw-tracker-contracts";
import { loadCreditCardCupos } from "../cards/config.js";
import { applyBankAccountBalances, ledgerBalanceInOwnCurrency } from "../bankAccountBalances.js";
import { ccOwedByCurrency, ccOwedTotalIn } from "../ccOwedByCurrency.js";
import { chileCalendarAddDays, dateAtTimeZoneWallClock } from "../chileDate.js";
import type { DailyRunStep } from "../dailyRunLog.js";
import { withAppMessageJob } from "../appMessages.js";
import { db } from "../db.js";
import { ingestRunById, markIngestRunRequested, recordIngestRunMessage } from "../ingestRuns.js";
import { DAILY_SLOT_HOUR_CHILE, DAILY_SLOT_LABEL, decideLiderPoll, decideSantanderBalancePoll, nightlySlotAtOrBefore } from "../ingestRunPolicy.js";
import { INGEST_SERVICE_WORKER, SCHEDULER_ENQUEUED_BY } from "../ingestRunScheduler.js";
import { bankDifferenceConditionKey } from "../bankDifferenceNotices.js";
import { INGEST_TASKS } from "../ingestTasks.js";
import { claimJob, completeJob, enqueueJob, heartbeatJob } from "../jobQueue.js";
import { isChileBusinessDay } from "../marketHolidays.js";
import { recordBankCupoCapture } from "../santanderBankCupo.js";
import { addMonths, monthOf, type Person, type Ymd } from "./person.js";
import { demoErrorDay, writeDemoServerError } from "./serverErrorStory.js";
import { bankBalanceOffset, bankBalanceStoryReadNights, planBankBalanceStory, type BankBalanceStory } from "./bankBalanceStory.js";
import { ibkrStoryDays, planIbkrCashStory, writeIbkrMorning, writeIbkrNight } from "./ibkrCashStory.js";
import { writeTriagePick, type TriageModelAnswer } from "./triageHistory.js";
import { demoTriageDir } from "./demoTriageDir.js";
import { s3FindingDraft, writeS3ShadowRecord } from "./modelTriageStory.js";
import { stream, type Rng } from "./rng.js";
import type { Acct, Ledger } from "./simulate.js";

const HOUR_MS = 3_600_000;
/** The triage pick runs at 07:40 Chile: after this hour's :30 poll. */
const TRIAGE_PICK_AFTER_HOUR = 7;

function chileAt(ymd: Ymd, hour: number, minute = 0): Date {
  return dateAtTimeZoneWallClock(ymd, hour, minute, "America/Santiago");
}

/** A step of `lo`–`hi` seconds, rounded to tenths like the runners' timings. */
function step(r: Rng, label: string, lo: number, hi: number, ok = true): DailyRunStep {
  return { label, ok, seconds: Math.round(r.range(lo, hi) * 10) / 10 };
}

type MailDoc = { label: "Santander e-mail documents" | "BCI statement e-mail"; what: string };

/**
 * The hour (Chile, `YYYY-MM-DD HH`) each mail-borne document landed, from the documents the
 * generator rendered: card statements a day after their close, cartolas a few days into the next
 * month. The hourly poll at :30 of that hour imports it.
 */
function mailArrivals(ledger: Ledger, person: Person, fromYmd: Ymd, toYmd: Ymd): Map<string, MailDoc[]> {
  const out = new Map<string, MailDoc[]>();
  const add = (ymd: Ymd, r: Rng, doc: MailDoc) => {
    if (ymd < fromYmd || ymd > toYmd) return;
    const key = `${ymd} ${String(r.int(9, 19)).padStart(2, "0")}`;
    out.set(key, [...(out.get(key) ?? []), doc]);
  };
  for (const s of ledger.statements) {
    const card = person.cards.find((c) => c.key === s.card)!;
    const r = stream(person.seed, `${s.close}|ingest|statement|${s.card}|${s.currency}`);
    const label = card.issuer === "bci" ? "BCI statement e-mail" : "Santander e-mail documents";
    add(chileCalendarAddDays(s.close, r.int(1, 2)), r, { label, what: `${card.displayName} ${s.currency.toUpperCase()} statement` });
  }
  // One cartola mail a month (cuenta corriente and cuenta vista together), from the account's first month.
  const firstBankMonth = ledger.bank.reduce<string | null>((m, b) => (m == null || b.date < m ? b.date : m), null);
  if (firstBankMonth) {
    for (let m = monthOf(firstBankMonth); `${addMonths(m, 1)}-01` <= toYmd; m = addMonths(m, 1)) {
      const r = stream(person.seed, `${m}|ingest|cartola`);
      let d = `${addMonths(m, 1)}-01`;
      for (let k = r.int(2, 4); k > 0; ) {
        d = chileCalendarAddDays(d, 1);
        if (isChileBusinessDay(d)) k -= 1;
      }
      add(d, r, { label: "Santander e-mail documents", what: `cartolas ${m}` });
    }
  }
  return out;
}

/** The checks' rows carry `datetime('now')`; give them the run's instant. */
function redateChecks(at: Date, firstMessageId: number): void {
  const stamp = sqliteUtcText(at);
  db.prepare(`UPDATE app_messages SET created_at = ? WHERE id > ?`).run(stamp, firstMessageId);
  redateResolutions(at);
  db.prepare(`UPDATE cc_bank_cupo_captures SET checked_at = ? WHERE checked_at IS NOT NULL AND observed_at = ?`).run(stamp, at.toISOString());
  db.prepare(
    `UPDATE cc_bank_cupo_checks SET checked_at = ? WHERE snapshot_id IN (
       SELECT s.id FROM cc_bank_cupo_snapshots s JOIN cc_bank_cupo_captures c ON c.id = s.capture_id WHERE c.observed_at = ?)`
  ).run(stamp, at.toISOString());
  db.prepare(
    `UPDATE bank_account_balance_checks SET checked_at = ? WHERE snapshot_id IN (
       SELECT id FROM bank_account_balance_snapshots WHERE observed_at = ?)`
  ).run(stamp, at.toISOString());
  db.prepare(`UPDATE bank_account_balance_snapshots SET created_at = ? WHERE observed_at = ?`).run(stamp, at.toISOString());
}

function maxMessageId(): number {
  return (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
}

/**
 * The night's bank checks, as the nightly's «CC bank cupo check» step runs them after the session:
 * the Santander card's cupo per currency and the declared deposit accounts' balances, each stated
 * as what the ledger holds that night (they agree; a mismatch would be a fiction nobody can fix).
 */
function nightlyBankChecks(ids: Map<Acct, number>, person: Person, ymd: Ymd, observedAt: Date, bankStory: BankBalanceStory | null): void {
  const card = person.cards.find((c) => c.issuer === "santander");
  const cardId = card ? ids.get(`card:${card.key}` as Acct) : undefined;
  const source = `demo-card-movements-${observedAt.toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`;
  if (card && cardId != null) {
    const cupos = loadCreditCardCupos(cardId);
    const owed = ccOwedByCurrency(cardId, ymd);
    const bankAccount = `8000${card.last4}`;
    const row = (currency: "clp" | "usd", used: number, limit: number) => ({ // convention-ok: the demo replays Santander's peso and dollar products
      account_id: cardId,
      currency,
      bank_account: bankAccount,
      plastic_last4: card.last4,
      cupo_total: Math.max(limit, used),
      cupo_utilizado: used,
      cupo_disponible: Math.max(limit, used) - used,
    });
    recordBankCupoCapture(
      "santander",
      source,
      {
        status: "present",
        observed_at: observedAt.toISOString(),
        rows: [
          row("clp", Math.round(ccOwedTotalIn(owed, "clp")), cupos.get("clp") ?? 0),
          row("usd", Math.round(ccOwedTotalIn(owed, "usd") * 100) / 100, cupos.get("usd") ?? 0),
        ],
      },
      new Map(owed.close_iso ? [[bankAccount, { close_iso: owed.close_iso }]] : [])
    );
  }
  const declared = db
    .prepare(`SELECT account_id, number, currency FROM bank_account_numbers WHERE issuer = 'santander' ORDER BY account_id`)
    .all() as { account_id: number; number: string; currency: "clp" | "usd" }[]; // convention-ok: the demo replays Santander's peso and dollar products
  if (declared.length > 0) {
    applyBankAccountBalances(
      {
        issuer: "santander",
        observed_at: observedAt.toISOString(),
        accounts: declared.map((d) => ({
          number: d.number,
          product: "checking" as const,
          currency: d.currency,
          // The reader the check uses, so the stated balance is the ledger's to the cent (S3's peso
          // account aside: from its night the bank leaves one debit out, bankBalanceStory.ts).
          balance:
            ledgerBalanceInOwnCurrency(d.account_id, d.currency, ymd) +
            (bankStory == null ? 0 : bankBalanceOffset(bankStory, d.account_id, ymd)),
          label: d.currency === "usd" ? "Cuenta Corriente USD" : "Cuenta Corriente", // convention-ok: the demo replays Santander's peso and dollar products
          status: "active",
        })),
      },
      source
    );
  }
  INGEST_TASKS.cc_bank_cupo_check({ dry_run: false, recheck: false });
}

/**
 * The step labels the demo writes, under the real unit that runs each (`ingest/src/runner/atoms.ts`
 * and the polls), by the poll's unit id. A unit named in no list has no simulated step.
 */
const DEMO_NIGHTLY_STEPS: Readonly<Record<string, readonly string[]>> = {
  "santander-session": ["fetch Santander"],
  mail: ["Santander e-mail documents", "BCI statement e-mail", "AFC cartolas e-mail"],
  inbox: ["inbox pipeline"],
  "santander-imports": ["Santander movements", "Santander USD movements"],
  "lider-fetch": ["fetch Lider BCI"],
  "lider-import": ["Lider BCI movements"],
  "card-checks": ["Convert CC payment mirrors after card feed", "Mortgage card match check"],
  transfers: ["Transfer mails"],
  "payment-receipts": ["Payment receipt mails"],
  "utility-bills": ["Utility bill mails"],
  "broker-fetch": ["fetch broker e-mail"],
  "broker-imports": ["broker e-mail check"],
  "afp-uno": ["AFP UNO (apply)"],
  payslips: ["parse payslips", "payroll parameters", "import payslips"],
  "statement-json": ["Santander statements (apply)"],
  "statement-checks": ["CC bank cupo check"],
};

const DEMO_HOURLY_STEPS: Readonly<Record<string, readonly string[]>> = {
  santander: ["Santander balance poll"],
  "lider-fetch": ["fetch Lider BCI (hourly)"],
  "lider-import": ["Lider BCI movements (hourly)"],
  imports: ["CC bank cupo check (Lider BCI)"],
  transfers: ["Pair transfer notices", "Book incoming wires"],
};

const DEMO_MAIL_STEPS: Readonly<Record<string, readonly string[]>> = {
  mail: ["Santander e-mail documents", "BCI statement e-mail"],
  imports: ["inbox pipeline"],
  transfers: ["Transfer mails"],
};

const POLL_DEMO = {
  nightly: { table: DAILY_POLL_UNITS, steps: DEMO_NIGHTLY_STEPS },
  hourly: { table: HOURLY_POLL_UNITS, steps: DEMO_HOURLY_STEPS },
  mail: { table: MAIL_POLL_UNITS, steps: DEMO_MAIL_STEPS },
} as const;

/** What a unit the demo does not simulate says about itself. */
const NOT_SIMULATED = "not simulated on the demo";

/**
 * A run's shape from the real poll's table (`DAILY_POLL_UNITS` / `HOURLY_POLL_UNITS`): every unit
 * declared in the table's order, each step tagged with the unit that runs it (and listed in the
 * units' order, as the real report lists them). A unit with no step and no skip of its own is drawn
 * skipped as «not simulated on the demo». A step in no unit, or a skip for an unknown unit, throws.
 */
export function demoRunShape(
  kind: IngestPollKind,
  steps: readonly DailyRunStep[],
  skipped: Readonly<Record<string, IngestRunUnitSkip[]>> = {}
): { units: IngestRunUnit[]; steps: DailyRunStep[] } {
  const table: Readonly<Record<string, RunUnitDescription>> = POLL_DEMO[kind].table;
  const stepUnits: Readonly<Record<string, readonly string[]>> = POLL_DEMO[kind].steps;
  const ids = Object.keys(table);
  for (const id of [...Object.keys(stepUnits), ...Object.keys(skipped)]) if (!table[id]) throw new Error(`demo ingest: unknown unit ${id}`);
  const unitOf = new Map(Object.entries(stepUnits).flatMap(([id, labels]) => labels.map((label) => [label, id] as const)));
  const tagged = steps.map((st) => {
    const unit = unitOf.get(st.label);
    if (!unit) throw new Error(`demo ingest: step «${st.label}» is in no unit`);
    return { ...st, unit };
  });
  // Array.sort is stable: a unit's steps keep their order.
  tagged.sort((x, y) => ids.indexOf(x.unit) - ids.indexOf(y.unit));
  const ran = new Set(tagged.map((st) => st.unit));
  const units = ids.map((id): IngestRunUnit => {
    const u = table[id]!;
    const own = skipped[id] ?? [];
    const skips = own.length === 0 && !ran.has(id) ? [{ label: u.label, reason: NOT_SIMULATED }] : own;
    return { id, label: u.label, stage: u.stage, after: [...u.after], outcome: "ran", ...(skips.length ? { skipped: skips } : {}) };
  });
  const problem = ingestRunShapeProblem(units, tagged);
  if (problem) throw new Error(`demo ingest: ${problem}`);
  return { units, steps: tagged };
}

export type RunPlan = {
  kind: IngestPollKind;
  slot: Date;
  reason: string;
  steps: DailyRunStep[];
  activity: boolean;
  santander: { request: "balance-poll" | null; reason: string | null; outcome: "ok" | "failed" | null };
  /** Steps a unit's gate left out, and why, by unit id. */
  skipped?: Record<string, IngestRunUnitSkip[]>;
  /** Run after the steps' first ~minute: the night's bank checks. */
  bankChecks?: Ymd;
};

/**
 * `lider` is a stream of its own for the Lider BCI steps (null: the person has no BCI card that
 * day, so the run says nothing of Lider): drawing their seconds from the day's stream would move
 * every later draw of the history.
 */
export function nightlyPlan(r: Rng, ymd: Ymd, payslipNight: boolean, hasMortgage: boolean, bankFails: boolean, lider: Rng | null): RunPlan {
  const steps: DailyRunStep[] = [
    // A failed bank session ends on the login page's wait running out: a transient failure, as the fetcher classifies it.
    { ...step(r, "fetch Santander", bankFails ? 92 : 64, bankFails ? 96 : 110, !bankFails), ...(bankFails ? { failure_class: { class: "transient" as const, kind: "timeout" as const } } : {}) },
    step(r, "Santander e-mail documents", 3, 8),
    step(r, "BCI statement e-mail", 2, 6),
    step(r, "AFC cartolas e-mail", 2, 5),
    step(r, "inbox pipeline", 11, 26),
    step(r, "Santander movements", 2, 5),
    step(r, "Santander USD movements", 1, 3),
    step(r, "Convert CC payment mirrors after card feed", 1, 3),
    ...(hasMortgage ? [step(r, "Mortgage card match check", 1, 2)] : []),
    step(r, "Transfer mails", 6, 13),
    step(r, "Payment receipt mails", 5, 11),
    step(r, "Utility bill mails", 4, 9),
    step(r, "fetch broker e-mail", 3, 7),
    step(r, "broker e-mail check", 1, 2),
    step(r, "AFP UNO (apply)", 24, 41),
    ...(payslipNight ? [step(r, "parse payslips", 3, 6), step(r, "payroll parameters", 2, 4), step(r, "import payslips", 2, 5)] : []),
    step(r, "Santander statements (apply)", 2, 6),
    step(r, "CC bank cupo check", 2, 5),
    ...(lider ? [step(lider, "fetch Lider BCI", 20, 36), step(lider, "Lider BCI movements", 1, 3)] : []),
  ];
  return {
    kind: "nightly",
    slot: nightlySlotAtOrBefore(chileAt(ymd, 23, 59)),
    reason: `${DAILY_SLOT_LABEL} slot, on time`,
    steps,
    activity: true,
    santander: { request: null, reason: null, outcome: bankFails ? "failed" : "ok" },
    bankChecks: bankFails ? undefined : ymd,
  };
}

/** Why the server left the balance poll out of a demo hourly (`decideSantanderBalancePoll`'s words). */
function demoSkipReason(slot: Date): string {
  const d = decideSantanderBalancePoll({ now: slot, state: null });
  if (!("skip" in d)) throw new Error(`demo ingest: the ${slot.toISOString()} poll would ask for the bank`);
  return d.skip;
}

/** What the runner records on `lider-import` when the hour read no listing (`sourcesPoll.ts`, regular profile). */
const LIDER_NOT_READ = "no Lider BCI listing was read this hour";

/** Whether the server would ask for the Lider read at the slot; throws where it disagrees with the demo's own choice. */
function liderPollAsked(slot: Date, demoPolls: boolean): boolean {
  const asks = "request" in decideLiderPoll({ now: slot, state: null });
  if (asks !== demoPolls) throw new Error(`demo ingest: the ${slot.toISOString()} poll ${asks ? "would" : "would not"} read Lider BCI, the demo ${demoPolls ? "does" : "does not"}`);
  return asks;
}

/** Why the server left the Lider read out of a demo hourly (`decideLiderPoll`'s words). */
function liderSkipReason(slot: Date): string {
  const d = decideLiderPoll({ now: slot, state: null });
  if (!("skip" in d)) throw new Error(`demo ingest: the ${slot.toISOString()} poll would ask for Lider BCI`);
  return d.skip;
}

/** A bank mail under an unknown subject over the fetch's bound: recorded, not fetched, a notice of the fetch (ingest-sources «A notice is seen»). */
const OVERSIZED_MAIL_NOTICE =
  "Santander documents: not fetched — Condiciones.pdf is 31 MB, over the 25 MB bound of a mail under an unknown subject";

/** The hourly poll: the bank's balance poll and Lider BCI's card site, and the settles of the stored notices. */
export function hourlyPlan(r: Rng, slot: Date, balancePoll: boolean, lider: Rng | null): RunPlan {
  const steps: DailyRunStep[] = [
    ...(balancePoll ? [step(r, "Santander balance poll", 24, 37)] : []),
    step(r, "Pair transfer notices", 1, 3),
    step(r, "Book incoming wires", 1, 2),
  ];
  // Lider BCI: the server's own answer for this slot decides (a step when it asks, its reason when
  // it does not); the demo reads the card site exactly where it polls the bank.
  const liderAsked = lider != null && liderPollAsked(slot, balancePoll);
  const skipped: Record<string, IngestRunUnitSkip[]> = {};
  if (!balancePoll) skipped.santander = [{ label: "Santander balance poll", reason: demoSkipReason(slot) }];
  if (lider) {
    if (liderAsked) {
      steps.push(step(lider, "fetch Lider BCI (hourly)", 20, 36), step(lider, "Lider BCI movements (hourly)", 1, 3), step(lider, "CC bank cupo check (Lider BCI)", 1.5, 4));
    } else {
      skipped["lider-fetch"] = [{ label: "fetch Lider BCI (hourly)", reason: liderSkipReason(slot) }];
      skipped["lider-import"] = [{ label: "Lider BCI movements (hourly)", reason: LIDER_NOT_READ }];
    }
  }
  // What the imports unit finds nothing to do for (`runSourcesPoll`, regular profile): no checking listing, no photo.
  skipped.imports = [{ label: "inbox pipeline", reason: "nothing new staged" }];
  return {
    kind: "hourly",
    slot,
    reason: ":30 slot, on time",
    steps,
    activity: false,
    santander: balancePoll
      ? { request: "balance-poll", reason: "hourly: the bank's balances against the app", outcome: "ok" }
      : { request: null, reason: null, outcome: null },
    // The server's own words for a poll it left out.
    skipped,
  };
}

/** What the mail poll records for a command the probe did not find due (`runMailPoll`). */
const MAIL_NOT_DUE = "no new mail from its senders";

/** A mail command that can fail in the demo; the next hour's mail run takes it up again. */
type MailRetry = "Santander e-mail documents" | "Transfer mails";

/**
 * The mail poll minutes after a document's mail landed (`mailPoll.ts`): the fetchers the probe
 * found due, what they staged imported in the same run. `retry` is the command that failed in the
 * previous mail run: its mail is still unread, so the probe finds it due again. `failed` is the
 * command this run failed, if any.
 */
export function mailPlan(
  r: Rng,
  slot: Date,
  docs: readonly MailDoc[],
  mailFails: boolean,
  oversizedMail: boolean,
  retry: MailRetry | null = null
): RunPlan & { failed: MailRetry | null } {
  const failing = mailFails ? r.pick(["Santander e-mail documents", "Transfer mails"] as const) : null;
  const has = (label: MailDoc["label"]) => docs.some((d) => d.label === label);
  const santanderDue = has("Santander e-mail documents") || failing === "Santander e-mail documents" || retry === "Santander e-mail documents" || oversizedMail;
  const transfersDue = failing === "Transfer mails" || retry === "Transfer mails";
  const steps: DailyRunStep[] = [
    ...(santanderDue
      ? [{ ...step(r, "Santander e-mail documents", has("Santander e-mail documents") ? 5 : 2, has("Santander e-mail documents") ? 9 : 5, failing !== "Santander e-mail documents"), ...(oversizedMail ? { notices: [OVERSIZED_MAIL_NOTICE] } : {}) }]
      : []),
    ...(has("BCI statement e-mail") ? [step(r, "BCI statement e-mail", 4, 7)] : []),
    ...(docs.length > 0 ? [step(r, "inbox pipeline", 14, 38)] : []),
    ...(transfersDue ? [step(r, "Transfer mails", 3, 7, failing !== "Transfer mails")] : []),
  ];
  const skipped: Record<string, IngestRunUnitSkip[]> = {
    mail: [
      ...(santanderDue ? [] : [{ label: "Santander e-mail documents", reason: MAIL_NOT_DUE }]),
      ...(has("BCI statement e-mail") ? [] : [{ label: "BCI statement e-mail", reason: MAIL_NOT_DUE }]),
    ],
    imports: docs.length > 0 ? [] : [{ label: "inbox pipeline", reason: "nothing new staged" }],
    ...(transfersDue ? {} : { transfers: [{ label: "Transfer mails", reason: MAIL_NOT_DUE }] }),
  };
  for (const [k, v] of Object.entries(skipped)) if (v.length === 0) delete skipped[k];
  return {
    kind: "mail",
    slot,
    reason: `mail due: ${santanderDue ? "santander-docs (new mail (1))" : transfersDue ? "transfer-mails (new mail (1))" : "lider-statements (new mail (1))"}`,
    steps,
    activity: docs.length > 0,
    santander: { request: null, reason: null, outcome: null },
    skipped,
    failed: failing,
  };
}

/** One run through the queue, the run row and its message, re-dated to the run. */
function writeRun(plan: RunPlan, r: Rng, onStarted: (start: Date, jobId: number) => void): void {
  const enqueuedAt = new Date(plan.slot.getTime() + r.int(1, 25) * 1000);
  const { job } = enqueueJob(
    {
      kind: `ingest.${plan.kind}`,
      dedupe_key: `ingest.${plan.kind}`,
      payload: { slot: plan.slot.toISOString() },
      enqueued_by: SCHEDULER_ENQUEUED_BY,
      reason: plan.reason,
      not_before: plan.slot,
      stale_after: plan.kind === "hourly" ? new Date(plan.slot.getTime() + HOUR_MS) : null,
    },
    enqueuedAt
  );
  const start = new Date(enqueuedAt.getTime() + r.int(1, 4) * 1000);
  if (!claimJob(job.id, INGEST_SERVICE_WORKER, start)) throw new Error(`demo: ingest job ${job.id} could not be claimed`);
  const runId = markIngestRunRequested(
    plan.kind,
    plan.slot,
    plan.reason,
    start,
    plan.santander.request ? { mode: plan.santander.request, reason: plan.santander.reason ?? "" } : null,
    job.id
  );
  onStarted(start, job.id);
  const seconds = plan.steps.reduce((s, x) => s + (x.seconds ?? 0), 0);
  const finished = new Date(start.getTime() + Math.round((seconds + r.range(2, 6)) * 1000));
  heartbeatJob(job.id, new Date(Math.min(finished.getTime(), start.getTime() + 60_000)));
  const shape = demoRunShape(plan.kind, plan.steps, plan.skipped);
  const failedSteps = plan.steps.filter((s) => !s.ok).length;
  const ok = failedSteps === 0;
  db.prepare(
    `UPDATE ingest_runs SET status = ?, started_at = ?, finished_at = ?, exit_code = ?, failed_steps = ?,
       steps_json = ?, units_json = ?, santander_outcome = ?, activity = ?, dry_run = 0, recorded_at = ?
     WHERE id = ?`
  ).run(
    ok ? "done" : "failed",
    start.toISOString(),
    finished.toISOString(),
    failedSteps,
    failedSteps,
    JSON.stringify(shape.steps),
    JSON.stringify(shape.units),
    plan.santander.outcome,
    plan.activity ? 1 : 0,
    finished.toISOString(),
    runId
  );
  completeJob(
    job.id,
    {
      ok,
      result: { ingest_run_id: runId, exit_code: failedSteps, failed_steps: failedSteps, dry_run: false },
      error: ok ? null : `exit ${failedSteps}, ${failedSteps} failed step(s)`,
    },
    finished
  );
  const nowYmd = chileDayOf(finished);
  const before = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM app_messages`).get() as { id: number }).id;
  recordIngestRunMessage(ingestRunById(runId)!, { nowYmd });
  // The run report and, on a poll with notices, its notification: both written at the run's end.
  db.prepare(`UPDATE app_messages SET created_at = ? WHERE id > ?`).run(sqliteUtcText(finished), before);
  redateResolutions(finished);
}

/**
 * A clean run resolved the open failures at the wall clock; it happened at `at`. Runs are written
 * oldest first, so every earlier resolution is at or before `at` and only this run's are later.
 */
function redateResolutions(at: Date): void {
  const stamp = sqliteUtcText(at);
  db.prepare(`UPDATE app_messages SET resolved_at = ? WHERE resolved_at > ?`).run(stamp, stamp);
}

/**
 * Write `person.ingestHistoryDays` days of runs ending the night before `today`. Notifications
 * older than two days are marked read: a visitor's badge, and the Activity page's «Needs
 * attention», show only the latest findings.
 */
export function writeIngestHistory(ledger: Ledger, ids: Map<Acct, number>, person: Person, today: Ymd): void {
  const days = person.ingestHistoryDays;
  if (days <= 0) return;
  const lastNight = chileCalendarAddDays(today, -1);
  const firstDay = chileCalendarAddDays(today, -days);
  const arrivals = mailArrivals(ledger, person, firstDay, lastNight);
  const payslipNights = new Set(ledger.payslips.map((p) => p.payDate));
  const hasMortgage = ledger.mortgages.length > 0;
  const triageStoryNight = chileCalendarAddDays(today, -2);
  const besideTriageStory = [chileCalendarAddDays(today, -3), lastNight];

  // IBKR's cash story (its own stream): the days before the history are driven here, the rest inside it.
  const ibkr = planIbkrCashStory(today, stream(person.seed, `ibkr-cash|${today}`));
  const bankStory = person.bankBalanceStory ? planBankBalanceStory(today, stream(person.seed, `bank-balance|${today}`)) : null;
  const bankStoryReads = bankStory == null ? [] : bankBalanceStoryReadNights(bankStory);
  // S3's model answer: stored by the first pick that takes the condition up, its shadow record beside the demo DB.
  let modelAnswer: TriageModelAnswer | null = null;
  if (bankStory != null) {
    const key = bankDifferenceConditionKey("balance", bankStory.account_id, "clp"); // convention-ok: the demo replays Santander's peso product
    const triageDir = demoTriageDir();
    fs.rmSync(triageDir, { recursive: true, force: true });
    let answered = false;
    modelAnswer = (k, jobId, at) => {
      if (k !== key || answered) return null;
      answered = true;
      writeS3ShadowRecord(triageDir, jobId, k, at);
      return s3FindingDraft(k, bankStory);
    };
  }
  const triageStream = (ymd: Ymd): Rng => stream(person.seed, `${monthOf(ymd)}|triage|${ymd}`);
  const seenSlots = new Set<number>();
  // A mail command that failed: the next hour's mail run reads its mail again.
  let mailRetry: MailRetry | null = null;
  db.transaction(() => {
    if (ibkr != null) {
      for (const ymd of ibkrStoryDays(ibkr).filter((d) => d < firstDay)) {
        if (ibkr.picks.has(ymd)) writeTriagePick(ymd, triageStream(ymd), modelAnswer);
        writeIbkrMorning(ibkr, ymd);
        writeIbkrNight(ibkr, ymd);
      }
    }
    for (let ymd = firstDay; ymd <= lastNight; ymd = chileCalendarAddDays(ymd, 1)) {
      // One stream per day, drawn in a fixed order: a day's runs never depend on another day's.
      const r = stream(person.seed, `${monthOf(ymd)}|ingest|${ymd}`);
      // The night before last the bank session always fails, so the morning's triage pick finds it (transient) and last night's run passes it.
      // The nights beside it never fail: one before would open the condition a day early, and one after would leave it open.
      // S3's night and the one before always run their checks (bankBalanceStory.ts); the draw is still made, so the stream stays put.
      const bankFails = (r.chance(1 / 28) && !bankStoryReads.includes(ymd) && !besideTriageStory.includes(ymd)) || ymd === triageStoryNight;
      // Lider BCI's steps draw from streams of their own, so the day's draws above and below stay put.
      const hasLider = person.cards.some((c) => c.issuer === "bci" && c.from <= monthOf(ymd));
      const liderStream = (label: string): Rng | null => (hasLider ? stream(person.seed, `${monthOf(ymd)}|ingest|${ymd}|lider|${label}`) : null);
      const writeNightly = (): void => {
        const plan = nightlyPlan(r, ymd, payslipNights.has(ymd), hasMortgage, bankFails, liderStream("nightly"));
        writeRun(plan, r, (start, jobId) => {
          const checksYmd = plan.bankChecks;
          if (!checksYmd) return;
          const before = maxMessageId();
          // The checks run once the session's movements are in, about two minutes in.
          const at = new Date(start.getTime() + 2 * 60_000);
          // The checks run in the nightly's «CC bank cupo check» step: their messages are the run's job's.
          withAppMessageJob(jobId, () => nightlyBankChecks(ids, person, checksYmd, at, bankStory));
          redateChecks(at, before);
        });
      };
      let carried: readonly MailDoc[] = [];
      for (let hour = 0; hour < 24; hour++) {
        const slot = new Date(chileAt(ymd, hour).getTime() + 30 * 60_000);
        if (slot.getTime() > chileAt(lastNight, 23, 59).getTime()) break;
        // A daylight-saving change repeats or skips an hour of the wall clock; a slot runs once.
        if (seenSlots.has(slot.getTime())) continue;
        seenSlots.add(slot.getTime());
        const arrived = arrivals.get(`${ymd} ${String(hour).padStart(2, "0")}`) ?? [];
        // The daily slot runs the nightly instead of that hour's poll; the mail that hour waits for the next hour's mail run.
        if (hour === DAILY_SLOT_HOUR_CHILE) {
          writeNightly();
          // IBKR's cash, read after the nightly on the story's nights.
          if (ibkr != null) writeIbkrNight(ibkr, ymd);
          carried = arrived;
          continue;
        }
        const docs = [...carried, ...arrived];
        carried = [];
        // Last day, 09:30: a PDF the inbox holds — the one finding «Needs attention» shows.
        const oversizedMail = ymd === lastNight && hour === 9;
        const mailFails = r.chance(1 / 240);
        // The mail poll runs minutes after the hour's mail (the probe's two-minute grid), before the :30 poll.
        if (docs.length > 0 || mailFails || oversizedMail || mailRetry != null) {
          const plan = mailPlan(r, new Date(slot.getTime() - 20 * 60_000), docs, mailFails, oversizedMail, mailRetry);
          mailRetry = plan.failed;
          writeRun(plan, r, () => {});
        }
        writeRun(hourlyPlan(r, slot, true, liderStream(`hourly|${hour}`)), r, () => {});
        // A route failing one afternoon (its own stream): the next morning's pick answers it with its stack.
        if (person.serverErrorStory && hour === 15 && ymd === demoErrorDay(today)) writeDemoServerError(today, stream(person.seed, `server-error|${today}`));
        // The triage's 07:40 pick, after the 07:30 hourly: its own stream, so the day's draws stay put.
        if (hour === TRIAGE_PICK_AFTER_HOUR) {
          writeTriagePick(ymd, triageStream(ymd), modelAnswer);
          if (ibkr != null) writeIbkrMorning(ibkr, ymd);
        }
      }
    }
    db.prepare(
      `UPDATE app_messages SET read_at = datetime(created_at, '+1 hour')
       WHERE kind = 'notification' AND read_at IS NULL AND created_at < ?`
    ).run(sqliteUtcText(chileAt(chileCalendarAddDays(today, -2), 0)));
  })();
}
