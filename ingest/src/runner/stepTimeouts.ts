/**
 * Time limits of the run's steps, in one place. A step that outlives its limit is killed
 * (its whole process group) and recorded as timed out: one hung bank session must not hold the
 * run, and the service heartbeats for the whole run, so nothing else would end it.
 * Each atom (`atoms.ts`) names the limit of its class; an atom with none takes {@link DEFAULT_STEP_TIMEOUT_MS}.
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
