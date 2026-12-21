/**
 * What became of an applied fix, and the ladder a kind of fix climbs (docs/condition-triage-plan.md
 * §4.1, §4.4). A fix is **confirmed** when the check itself resolved its episode
 * (`resolved_by = 'check'`) and **unconfirmed** when two reads after it still differed; a fix of
 * facts, which no read confirms, when its facts stood a week as it set them (unconfirmed when
 * something else changed one). Each kind of
 * fix (`triage_fix_patterns`) counts its confirmed fixes in a row; five earn the offer to apply that
 * kind automatically, which only the user turns on; the first Undo, unconfirmed fix or failed live
 * proof sends it back to asking.
 */
import { sqliteUtcText, dateFromSqliteUtc, chileDayOfSqliteUtc } from "../sqliteUtc.js";
import { TRIAGE_FIX_PATTERNS, type TriageFixPattern, type TriageFixPatternPatchInput, type TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { isFactAction, optionProofCloses } from "nw-tracker-contracts/triageActions";
import type { ConditionAutoFixesResponse, ConditionFindingDto, TriageFixPatternDto } from "nw-tracker-contracts/dto";
import { insertAppMessage } from "../appMessages.js";
import { chileWallClockAt } from "../chileDate.js";
import { serverConfig } from "../config.js";
import { db } from "../db.js";
import { InputError } from "../inputError.js";
import { fromMinorIn, isLoadedCurrency, roundToMinorIn, toMinorIn } from "../displayUnits.js";
import { factWritesIntact, factWritesOf } from "./factActions.js";
import { findingById } from "./findings.js";

/** Confirmed fixes in a row that earn the offer to apply a kind automatically. */
export const FIXES_TO_EARN_AUTO = 5;
/** Automatic fixes per Chile day, across every kind. */
export const MAX_AUTO_FIXES_PER_DAY = 3;
/** Reads after a fix that still differ before it counts as unconfirmed. */
const UNCONFIRMED_AFTER_READS = 2;
/** The kinds of fix that set facts: no amount or share count to cap. */
const FACT_FIX_PATTERNS: ReadonlySet<TriageFixPattern> = new Set(["dj1929.interest_payer_from_file", "dj1929.issuer_from_file"]);

/** Days a fact a fix set must stand, untouched and not undone, before the fix counts as confirmed. */
export const FACT_FIX_CONFIRM_DAYS = 7;

type PatternRow = {
  pattern: TriageFixPattern;
  mode: "ask" | "auto";
  confirmed_in_a_row: number;
  max_amount_minor: number | null;
  max_amount_currency: string | null;
  max_shares: number | null;
  promoted_at: string | null;
  demoted_at: string | null;
  demoted_reason: string | null;
};

function patternRow(pattern: TriageFixPattern): PatternRow {
  const row = db
    .prepare(
      `SELECT pattern, mode, confirmed_in_a_row, max_amount_minor, max_amount_currency, max_shares, promoted_at, demoted_at, demoted_reason
       FROM triage_fix_patterns WHERE pattern = ?`
    )
    .get(pattern) as PatternRow | undefined;
  if (!row) throw new Error(`triage_fix_patterns has no row for ${pattern}`);
  return row;
}

function patternDto(r: PatternRow): TriageFixPatternDto {
  const { max_amount_minor, max_amount_currency, ...rest } = r;
  if ((max_amount_minor == null) !== (max_amount_currency == null)) {
    throw new Error(`triage_fix_patterns ${r.pattern}: the amount cap and its currency are set together`);
  }
  const max_amount =
    max_amount_minor != null && max_amount_currency != null
      ? { amount: fromMinorIn(max_amount_minor, max_amount_currency), currency: max_amount_currency }
      : null;
  return {
    ...rest,
    max_amount,
    eligible: r.confirmed_in_a_row >= FIXES_TO_EARN_AUTO,
    capped: !FACT_FIX_PATTERNS.has(r.pattern),
    ...proposedCaps(r.pattern),
  };
}

/** The larger of a running cap and an amount, kept in the running cap's currency (another is skipped). */
function largerInCurrency(
  cap: { minor: number; currency: string } | null,
  minor: number,
  currency: string
): { minor: number; currency: string } | null {
  if (cap == null) return { minor, currency };
  return cap.currency === currency ? { minor: Math.max(cap.minor, minor), currency } : cap;
}

/**
 * The caps the switch offers: the largest share count among the kind's last five confirmed fixes,
 * and the largest amount among those in the newest one's currency (an amount in another currency
 * is no measure of it).
 */
function proposedCaps(pattern: TriageFixPattern): Pick<TriageFixPatternDto, "proposed_max_amount" | "proposed_max_shares"> {
  const ids = db
    .prepare(`SELECT id FROM condition_findings WHERE confirmed_at IS NOT NULL AND applied_option IS NOT NULL ORDER BY confirmed_at DESC LIMIT 50`)
    .all() as { id: number }[];
  let amount: { minor: number; currency: string } | null = null;
  let shares: number | null = null;
  let seen = 0;
  for (const { id } of ids) {
    if (seen === 5) break;
    const f = findingById(id);
    const option = f.options.find((o) => o.id === f.applied_option);
    if (option?.pattern !== pattern) continue;
    seen += 1;
    for (const a of option.actions) {
      if (isFactAction(a)) continue;
      const { amount: amt, currency } = a.body;
      if (typeof amt === "number" && typeof currency === "string") amount = largerInCurrency(amount, Math.abs(toMinorIn(amt, currency)), currency);
      const units = a.body.units_delta ?? a.body.unit_amount;
      if (typeof units === "number") shares = Math.max(shares ?? 0, Math.abs(units));
    }
  }
  return {
    proposed_max_amount: amount ? { amount: fromMinorIn(amount.minor, amount.currency), currency: amount.currency } : null,
    proposed_max_shares: shares,
  };
}

export function listFixPatterns(): TriageFixPatternDto[] {
  return TRIAGE_FIX_PATTERNS.map((p) => patternDto(patternRow(p)));
}

/** The user's switch (`PATCH /api/conditions/fix-patterns/:pattern`). Auto only once earned. */
export function setFixPatternMode(pattern: TriageFixPattern, patch: TriageFixPatternPatchInput): TriageFixPatternDto {
  const row = patternRow(pattern);
  if (patch.mode === "auto" && row.mode !== "auto" && row.confirmed_in_a_row < FIXES_TO_EARN_AUTO) {
    throw new InputError(`${pattern} has ${row.confirmed_in_a_row} confirmed fixes in a row, ${FIXES_TO_EARN_AUTO} earn automatic`, 409, {
      code: "not_eligible",
    });
  }
  const cap = patch.max_amount;
  if (cap != null && !isLoadedCurrency(cap.currency)) throw new InputError(`max_amount: ${cap.currency} is not a currency the app knows`);
  const capMinor = cap != null ? roundToMinorIn(cap.amount, cap.currency) : null;
  if (cap != null && capMinor != null && fromMinorIn(capMinor, cap.currency) !== cap.amount) {
    throw new InputError(`max_amount: ${cap.amount} is not a whole number of ${cap.currency.toUpperCase()} coins`);
  }
  db.prepare(
    `UPDATE triage_fix_patterns SET mode = ?,
       max_amount_minor = CASE WHEN ? THEN ? ELSE max_amount_minor END,
       max_amount_currency = CASE WHEN ? THEN ? ELSE max_amount_currency END,
       max_shares = CASE WHEN ? THEN ? ELSE max_shares END,
       promoted_at = CASE WHEN ? = 'auto' AND mode <> 'auto' THEN datetime('now') ELSE promoted_at END
     WHERE pattern = ?`
  ).run(
    patch.mode,
    cap !== undefined ? 1 : 0,
    capMinor,
    cap !== undefined ? 1 : 0,
    cap?.currency ?? null,
    patch.max_shares !== undefined ? 1 : 0,
    patch.max_shares ?? null,
    patch.mode,
    pattern
  );
  return patternDto(patternRow(pattern));
}

/** Back to asking, at once, with a notification saying which kind and why (§4.4). */
export function demotePattern(pattern: TriageFixPattern, reason: string): void {
  const row = patternRow(pattern);
  db.prepare(
    `UPDATE triage_fix_patterns SET mode = 'ask', confirmed_in_a_row = 0, demoted_at = datetime('now'), demoted_reason = ? WHERE pattern = ?`
  ).run(reason, pattern);
  if (row.mode === "auto") {
    insertAppMessage("notification", "A kind of fix went back to asking", `${pattern} is no longer applied automatically: ${reason}.`);
  }
}

/** The kind of the option a finding applied, or null (a model's option has none). */
export function appliedPatternOf(f: ConditionFindingDto): TriageFixPattern | null {
  if (f.applied_option == null) return null;
  return f.options.find((o) => o.id === f.applied_option)?.pattern ?? null;
}

type AppliedRow = { id: number; condition_key: string; episode_message_id: number; applied_at: string };

/** Reads of the key's check recorded after `since` (SQLite UTC), with whether each differed. */
function readsAfter(key: string, since: string): { mismatch: boolean }[] {
  if (key.startsWith("broker-balance:")) {
    const [, account, currency] = key.split(":");
    return (
      db
        .prepare(`SELECT status FROM broker_balance_reads WHERE account_id = ? AND currency = ? AND created_at > ? ORDER BY id`)
        .all(Number(account), currency, since) as { status: string }[]
    ).map((r) => ({ mismatch: r.status === "mismatch" }));
  }
  if (key.startsWith("broker-holding:")) {
    const [, broker, symbol] = key.split(":");
    return (
      db
        .prepare(`SELECT status FROM broker_holding_reads WHERE broker = ? AND symbol = ? AND created_at > ? ORDER BY id`)
        .all(broker, symbol, since) as { status: string }[]
    ).map((r) => ({ mismatch: r.status === "mismatch" }));
  }
  return [];
}

/** Applied `days` days or more before `now` (`applied_at` is SQLite UTC). */
function appliedDaysAgo(appliedAt: string, now: Date, days: number): boolean {
  return now.getTime() - dateFromSqliteUtc(appliedAt).getTime() >= days * 86_400_000;
}

/**
 * Stamps the outcome of every applied fix still waiting: confirmed when the check resolved its
 * episode, unconfirmed when two reads after it still differed (the kind goes back to asking). A fix
 * of facts has no read to wait for: it is confirmed once its facts stood {@link FACT_FIX_CONFIRM_DAYS}
 * days as it wrote them, and unconfirmed as soon as something else changed one. Run after each
 * broker read and before the outcomes are listed.
 */
export function settleFixOutcomes(now: Date = new Date()): void {
  const waiting = db
    .prepare(
      `SELECT id, condition_key, episode_message_id, applied_at FROM condition_findings
       WHERE applied_at IS NOT NULL AND undone_at IS NULL AND confirmed_at IS NULL AND unconfirmed_at IS NULL`
    )
    .all() as AppliedRow[];
  for (const w of waiting) {
    const episode = db.prepare(`SELECT resolved_at, resolved_by FROM app_messages WHERE id = ?`).get(w.episode_message_id) as
      | { resolved_at: string | null; resolved_by: "check" | "hand" | null }
      | undefined;
    const f = findingById(w.id);
    const pattern = appliedPatternOf(f);
    const facts = factWritesOf(w.id);
    if (facts.length > 0) {
      if (!factWritesIntact(facts)) {
        db.prepare(`UPDATE condition_findings SET unconfirmed_at = datetime('now') WHERE id = ?`).run(w.id);
        if (pattern) demotePattern(pattern, `a fact finding ${w.id} set on ${w.condition_key} was changed by something else`);
      } else if (appliedDaysAgo(w.applied_at, now, FACT_FIX_CONFIRM_DAYS)) {
        db.prepare(`UPDATE condition_findings SET confirmed_at = datetime('now') WHERE id = ?`).run(w.id);
        if (pattern) db.prepare(`UPDATE triage_fix_patterns SET confirmed_in_a_row = confirmed_in_a_row + 1 WHERE pattern = ?`).run(pattern);
      }
      continue;
    }
    if (episode?.resolved_by === "check") {
      db.prepare(`UPDATE condition_findings SET confirmed_at = ? WHERE id = ?`).run(episode.resolved_at, w.id);
      if (pattern) db.prepare(`UPDATE triage_fix_patterns SET confirmed_in_a_row = confirmed_in_a_row + 1 WHERE pattern = ?`).run(pattern);
      continue;
    }
    const mismatches = readsAfter(w.condition_key, w.applied_at).filter((r) => r.mismatch).length;
    if (mismatches >= UNCONFIRMED_AFTER_READS) {
      db.prepare(`UPDATE condition_findings SET unconfirmed_at = datetime('now') WHERE id = ?`).run(w.id);
      if (pattern) demotePattern(pattern, `fix of finding ${w.id} on ${w.condition_key} was not confirmed by the next two reads`);
    }
  }
}

/** Automatic fixes applied this Chile day (`applied_at` is SQLite UTC). */
function autoFixesToday(now: Date): number {
  const today = chileWallClockAt(now).ymd;
  const since = sqliteUtcText(new Date(now.getTime() - 36 * 3_600_000));
  const rows = db
    .prepare(`SELECT applied_at FROM condition_findings WHERE applied_by = 'auto' AND applied_at >= ?`)
    .all(since) as { applied_at: string }[];
  return rows.filter((r) => chileDayOfSqliteUtc(r.applied_at) === today).length;
}

export type AutoApplyDecision = { apply: true; option: TriageOption } | { apply: false; why: string };

/** The pure rule (§4.4): whether a received finding is applied without asking, before the live proof. */
export function mayAutoApply(
  f: Pick<ConditionFindingDto, "verdict" | "options" | "questions">,
  patterns: readonly TriageFixPatternDto[],
  input: { enabled: boolean; autoFixesToday: number; minorOf: (amount: number, currency: string) => number }
): AutoApplyDecision {
  if (!input.enabled) return { apply: false, why: "CONDITION_TRIAGE_AUTO_APPLY is off" };
  if (f.verdict !== "data_fix") return { apply: false, why: "not a data fix" };
  if (f.options.length !== 1) return { apply: false, why: "not exactly one option" };
  if (f.questions.length > 0) return { apply: false, why: "it asks a question" };
  const option = f.options[0];
  if (!option) return { apply: false, why: "no option" };
  if (option.pattern == null) return { apply: false, why: "the option has no kind" };
  const pattern = patterns.find((p) => p.pattern === option.pattern);
  if (!pattern || pattern.mode !== "auto") return { apply: false, why: `${option.pattern} is not automatic` };
  if (!optionProofCloses(option, option.proof)) return { apply: false, why: "its proof does not close the difference" };
  if (input.autoFixesToday >= MAX_AUTO_FIXES_PER_DAY) return { apply: false, why: `${MAX_AUTO_FIXES_PER_DAY} automatic fixes already today` };
  if (option.actions.length === 0) return { apply: false, why: "no action" };
  // A fact carries no amount or share count: the caps measure movements only.
  if (option.actions.every(isFactAction)) return { apply: true, option };
  for (const a of option.actions) {
    if (isFactAction(a)) return { apply: false, why: "an option mixes facts and movements" };
    const cap = pattern.max_amount;
    if (cap == null || pattern.max_shares == null) return { apply: false, why: "the kind has no caps" };
    const amount = a.body.amount;
    const currency = a.body.currency;
    if (typeof amount !== "number" || typeof currency !== "string") return { apply: false, why: "an action states no amount" };
    // The cap is counted in one currency: an amount in another is not measured against it.
    if (currency !== cap.currency) return { apply: false, why: `an action is in ${currency.toUpperCase()}, the amount cap in ${cap.currency.toUpperCase()}` };
    if (Math.abs(input.minorOf(amount, currency)) > input.minorOf(cap.amount, cap.currency)) return { apply: false, why: "an action is over the amount cap" };
    // The hand-entry path reads `units_delta`, or its alias `unit_amount`.
    const units = a.body.units_delta ?? a.body.unit_amount ?? null;
    if (units != null && (typeof units !== "number" || Math.abs(units) > pattern.max_shares)) return { apply: false, why: "an action is over the shares cap" };
  }
  return { apply: true, option };
}

export function autoApplyInputs(now: Date): { enabled: boolean; autoFixesToday: number } {
  return { enabled: serverConfig().conditionTriageAutoApply, autoFixesToday: autoFixesToday(now) };
}

/** `GET /api/conditions/auto-fixes`: the last 30 days' automatic fixes and every kind's mode. */
export function autoFixesView(): ConditionAutoFixesResponse {
  settleFixOutcomes();
  const ids = db
    .prepare(`SELECT id FROM condition_findings WHERE applied_by = 'auto' AND applied_at >= datetime('now', '-30 days') ORDER BY applied_at DESC`)
    .all() as { id: number }[];
  const fixes = ids.map(({ id }) => {
    const finding = findingById(id);
    const outcome = finding.undone_at
      ? ("undone" as const)
      : finding.unconfirmed_at
        ? ("unconfirmed" as const)
        : finding.confirmed_at
          ? ("confirmed" as const)
          : ("waiting" as const);
    return { finding, outcome };
  });
  return { fixes, patterns: listFixPatterns() };
}
