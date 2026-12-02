/**
 * Time limits of the run's steps, in one place. A step that outlives its limit is killed
 * (its whole process group) and recorded as timed out: one hung bank session must not hold the
 * run, and the service heartbeats for the whole run, so nothing else would end it.
 * `ingest(script, …)` takes a script's limit from {@link stepTimeoutMs}.
 */

const MINUTE = 60_000;

/** A step with no limit of its own. */
export const DEFAULT_STEP_TIMEOUT_MS = 15 * MINUTE;
/** Mail fetchers and mail pairers (a Gmail session each). */
export const MAIL_STEP_TIMEOUT_MS = 10 * MINUTE;
/** Bank sessions (Santander, Lider BCI): never retried at once, the next run tries again. */
export const BANK_SESSION_TIMEOUT_MS = 10 * MINUTE;
/** Portals (AFP UNO, AFC, MetLife, Buk, Racional), some with an e-mailed code. */
export const PORTAL_STEP_TIMEOUT_MS = 10 * MINUTE;
/** Server tasks and checks: a throw is a bug, a hang is one too. */
export const SERVER_TASK_TIMEOUT_MS = 5 * MINUTE;
/** The inbox pipeline (observed longest run: 1809 s). */
export const INBOX_PIPELINE_TIMEOUT_MS = 45 * MINUTE;
/** The card statement parser audit, after a parser change re-parses every PDF. */
export const PARSER_AUDIT_TIMEOUT_MS = 30 * MINUTE;
/** After SIGTERM to the step's process group, how long before SIGKILL. */
export const KILL_GRACE_MS = 10_000;

const BY_SCRIPT: Record<string, number> = {
  "fetch:santander-docs": MAIL_STEP_TIMEOUT_MS,
  "fetch:lider-statements": MAIL_STEP_TIMEOUT_MS,
  "fetch:lider-boletas": MAIL_STEP_TIMEOUT_MS,
  "fetch:fintual-docs": MAIL_STEP_TIMEOUT_MS,
  "fetch:apple-mail": MAIL_STEP_TIMEOUT_MS,
  "fetch:afc-cartolas": MAIL_STEP_TIMEOUT_MS,
  "fetch:buk-payslip-mails": MAIL_STEP_TIMEOUT_MS,
  "fetch:emails": MAIL_STEP_TIMEOUT_MS,
  "import:transfer-mails": MAIL_STEP_TIMEOUT_MS,
  "import:payment-receipt-mails": MAIL_STEP_TIMEOUT_MS,
  "import:utility-bills": MAIL_STEP_TIMEOUT_MS,
  "import:metlife-receipts": MAIL_STEP_TIMEOUT_MS,
  "import:shipment-mails": MAIL_STEP_TIMEOUT_MS,
  "fetch:santander": BANK_SESSION_TIMEOUT_MS,
  "fetch:lider-bci": BANK_SESSION_TIMEOUT_MS,
  "fetch:afp-uno": PORTAL_STEP_TIMEOUT_MS,
  "fetch:afc": PORTAL_STEP_TIMEOUT_MS,
  "fetch:metlife": PORTAL_STEP_TIMEOUT_MS,
  "fetch:buk-payslips": PORTAL_STEP_TIMEOUT_MS,
  "fetch:racional": PORTAL_STEP_TIMEOUT_MS,
  "server-task": SERVER_TASK_TIMEOUT_MS,
  "import:cfraser-inbox": INBOX_PIPELINE_TIMEOUT_MS,
  "audit:cc-parse": PARSER_AUDIT_TIMEOUT_MS,
};

/** The limit of a script's step: its own entry, else the default. */
export function stepTimeoutMs(script: string): number {
  return BY_SCRIPT[script] ?? DEFAULT_STEP_TIMEOUT_MS;
}
