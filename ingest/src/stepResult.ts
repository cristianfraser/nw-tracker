import fs from "node:fs";
import { ingestNoticeConditionKey, mergeKeyedNotices, type IngestKeyedNotices, type IngestNoticeFamily, type IngestStepFailureClass } from "nw-tracker-contracts";

/**
 * What a run step tells the runner, besides its exit status: how many documents a fetch staged,
 * how many rows an import wrote, which listings the bank's product summary asked for. The runner
 * gives each step a file (`NW_INGEST_STEP_RESULT`); the command writes its result there under
 * its own key, and the runner reads it once the step is over. Run by hand, nothing is written.
 */
export const STEP_RESULT_ENV = "NW_INGEST_STEP_RESULT";

export type StepResult = {
  /** Documents a fetch staged (mail documents, broker mail, a capture). */
  staged?: number;
  /** Rows an import wrote (movements written from mail, paid mortgage cuotas, interest credits). */
  inserted?: number;
  /**
   * An import that found nothing staged to import, and why («no fetched movement files»). Set on a
   * passing step only: the step passed and found nothing (`found` 0, `nothing` the reason), which the
   * pipeline view shows as «nothing new».
   */
  nothing_to_do?: string;
  /**
   * A bank import stopped at a document whose card or account no account on file is yet (only under
   * `WAIT_FOR_ACCOUNT_FLAG`): the document stays staged and the runner tries the import once more
   * after the steps that create accounts.
   */
  waiting_for_account?: true;
  /** Listings the bank's product summary asked to read (the balance poll). */
  fetch?: string[];
  /** A product the bank states differently from the app (the balance poll). */
  differs?: boolean;
  /** Shipments a carrier should read now, as the server lists them (the shipment check). */
  shipments_due?: number;
  /** The broker mail named a broker whose movement list must be read («racional»). */
  read_brokers?: string[];
  /** Mails of the broker an import left waiting for what the installation may get later (`brokers/mailsWaiting.ts`). */
  mails_waiting?: number;
  /** Fintual's own list of trades was sent for the trade mails that wait for a ticker: the runner sends them again. */
  listed_trades_sent?: true;
  /** Racional lists of an earlier crawl still staged: one with a held row, to be sent again (`racional/importReadsMain.ts`). */
  racional_lists_staged?: number;
  /** The brokers whose mail `fetch:emails` staged this run («fintual», «racional»). */
  mail_brokers?: string[];
  /** Why the step failed, in its own words: the run message lists them under the step. */
  problems?: string[];
  /**
   * What the user should see although the step passed (a file the organizer held): the run
   * message lists them under the step, and one no recent run said is notified. Never a
   * failure, and never read by a gate.
   */
  notices?: string[];
  /** What the run message keeps and asks nobody to look at (contracts `ingestRunStepSchema.logged`). */
  logged?: string[];
  /**
   * The keyed notices the command judged (contracts `ingestNotices.ts`): each family it evaluated
   * this run, even with nothing to report, and the keys that stand. Each its own condition on the
   * server, never one of `notices`. Report them with {@link reportKeyedNotices}.
   */
  keyed_notices?: IngestKeyedNotices;
  /** Months of mail history a first read has read, of all (`email/historyRead.ts`); set only by the runs that make one. */
  first_read?: { done: number; total: number };
  /**
   * The step failed because the bank's login is latched off (`loginLatch.ts`): the run report's
   * bank state raises it as `bank-login:<bank>`, so the step's failure is marked `latched` and
   * raises nothing of its own (`runStepRecord`). Set only by a failing command.
   */
  login_latched?: true;
  /**
   * What the command's failures were (`noteStepFailure`, `stepFailure.ts`): a class its source
   * decided, or `unclassified` for a failure nobody classified. Several reports merge by
   * {@link mergeStepFailureClass}; the runner writes the class on a failed step only, and leaves an
   * `unclassified` one out (`runStepRecord`).
   */
  failure_class?: StepFailureClassReport;
};

/** A failure as a command reports it: its class, or `unclassified`. */
export type StepFailureClassReport = IngestStepFailureClass | "unclassified";

const FAILURE_CLASS_RANK = { transient: 0, unclassified: 1, needs_owner: 2 } as const;

/**
 * Two failures of one step as one: a person's action outranks an unknown failure, which outranks a
 * transient one — a step is transient only when every failure it reported was. Of two of one rank,
 * the earlier stands.
 */
export function mergeStepFailureClass(a: StepFailureClassReport | undefined, b: StepFailureClassReport | undefined): StepFailureClassReport | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const rank = (c: StepFailureClassReport) => FAILURE_CLASS_RANK[c === "unclassified" ? c : c.class];
  return rank(b) > rank(a) ? b : a;
}

/**
 * Report this command's result; a no-op outside a run. Several reports merge, later fields
 * winning — except `notices`, `logged`, `problems` and `keyed_notices`, which add up, and `failure_class`,
 * merged by {@link mergeStepFailureClass} (a command's children
 * write to the same file: the inbox pipeline's withheld statements and its statement import's
 * refusal are both the step's problems).
 */
export function reportStepResult(result: StepResult, env: NodeJS.ProcessEnv = process.env): void {
  const file = env[STEP_RESULT_ENV];
  if (!file) return;
  // json-ok: the step's own result file, written below by this function
  const current = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8") || "{}") as StepResult) : {};
  const { notices: earlier = [], logged: earlierLogged = [], problems: earlierProblems = [], keyed_notices: earlierKeyed, failure_class: earlierClass, ...rest } = current;
  const { notices: added = [], logged: addedLogged = [], problems: addedProblems = [], keyed_notices: addedKeyed, failure_class: addedClass, ...fields } = result;
  const failureClass = mergeStepFailureClass(earlierClass, addedClass);
  const notices = [...earlier, ...added];
  const logged = [...earlierLogged, ...addedLogged];
  const problems = [...earlierProblems, ...addedProblems];
  const keyed = mergeKeyedNotices(earlierKeyed, addedKeyed);
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...rest,
      ...fields,
      ...(notices.length > 0 ? { notices } : {}),
      ...(logged.length > 0 ? { logged } : {}),
      ...(problems.length > 0 ? { problems } : {}),
      ...(keyed ? { keyed_notices: keyed } : {}),
      ...(failureClass ? { failure_class: failureClass } : {}),
    })
  );
}

/**
 * Report that this command judged `family` this run, with the notices that stand (none: the state
 * the family reports is over, and the server resolves its open keys). Call it only where the
 * judgment was made — a command that did not look says nothing. `subjectPrefixes` narrows the
 * judgment to the subjects it looked at (an empty list judged nothing and reports nothing).
 */
export function reportKeyedNotices(
  family: IngestNoticeFamily,
  notices: readonly { subject: string; text: string; facts?: string[] }[],
  env: NodeJS.ProcessEnv = process.env,
  opts: { subjectPrefixes?: readonly string[] } = {}
): void {
  // One notice per subject (the first): a key is listed once.
  const bySubject = new Map<string, { text: string; facts?: string[] }>();
  for (const n of notices) if (!bySubject.has(n.subject)) bySubject.set(n.subject, { text: n.text, ...(n.facts ? { facts: n.facts } : {}) });
  const keyed = [...bySubject].map(([subject, said]) => ({ key: ingestNoticeConditionKey(family, subject), ...said }));
  // A judgment of some subjects only (the cards a listing listed): the others' notices stand.
  const prefixes = opts.subjectPrefixes ? [...new Set(opts.subjectPrefixes)] : null;
  if (prefixes && prefixes.length === 0) return; // judged nothing
  const scopes = prefixes ? [{ family, subject_prefixes: prefixes }] : undefined;
  reportStepResult({ keyed_notices: { families: [family], ...(scopes ? { scopes } : {}), notices: keyed } }, env);
}

/** What the step's command reported; `{}` when it reported nothing. */
export function readStepResult(file: string): StepResult {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8").trim();
  // json-ok: the step's result file, written by reportStepResult in the step's process
  return raw ? (JSON.parse(raw) as StepResult) : {};
}
