/**
 * Applying a data fix and undoing it (docs/condition-triage-plan.md §3.3, §4.1, §4.4). A movement
 * option's actions go in through the hand-entry path (`createMovementForAccount`), so a fix is exactly
 * what the user would have typed; an option of facts sets each through the fact's own setter
 * (`factActions.ts`). Each is proven on the live database first: no movement of the action's day,
 * kind and amount exists yet (`expect_absent`), or the fact is still what it was (`expect_current`),
 * and the family's judge agrees once they are in (`optionProofCloses`: a movement option closes the
 * difference, an option of facts leaves fewer problems). A preview runs the same and rolls back.
 */
import type { ConditionFactWrite, ConditionFindingApplyResponse, ConditionFindingDto, ConditionFixWrite } from "nw-tracker-contracts/dto";
import type { TriageOption, TriageOptionId } from "nw-tracker-contracts/requests/conditionFindings";
import { isFactAction, optionProofCloses } from "nw-tracker-contracts/triageActions";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { insertAppMessage } from "../appMessages.js";
import { CASH_CHECKED_BROKERS, type CashCheckedBroker } from "nw-tracker-contracts";
import { accountOrNull, brokerCashAccountIdIn } from "../brokerAdapter.js";
import { db } from "../db.js";
import { toMinorIn } from "../displayUnits.js";
import { InputError } from "../inputError.js";
import { rolledBack } from "../ingestReceiver.js";
import { enqueueIngestUnitRun } from "../ingestRunScheduler.js";
import { createMovementForAccount, type MovementCreateWrite } from "../movementCreate.js";
import { deleteFixMovements, movementRecordsNaming } from "../movementWrites.js";
import { factWritesIntact, factWritesOf, recordFactWrites, restoreFactWrites, writeFactAction } from "./factActions.js";
import { appliedResultSchema, blockingQuestionsUnanswered, findingById, openEpisode } from "./findings.js";
import { judgeCondition } from "./families/index.js";
import type { JudgeReading } from "./families/types.js";
import { appliedPatternOf, autoApplyInputs, demotePattern, listFixPatterns, mayAutoApply } from "./ladder.js";

export type ApplyRefusal = { code: string; message: string };
type Applied = { writes: ConditionFixWrite[]; facts: ConditionFactWrite[]; before: JudgeReading; after: JudgeReading };

/** Judges agree when the difference is the same to a millionth of a unit (shares) or the coin. */
function sameDiff(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-6;
}

function movementExists(accountId: number, guard: { occurred_on: string; flow_kind: string; amount: number }, currency: string): boolean {
  const minor = toMinorIn(Math.abs(guard.amount), currency);
  return (
    db
      .prepare(
        `SELECT 1 FROM movements
         WHERE (account_id = ? OR from_account_id = ? OR to_account_id = ?) AND occurred_on = ? AND flow_kind = ?
           AND currency = ? AND amount_minor IN (?, ?) LIMIT 1`
      )
      .get(accountId, accountId, accountId, guard.occurred_on, guard.flow_kind, currency, minor, -minor) != null
  );
}

/** Writes the option's actions and judges before and after; throws `RefusedApply` to roll back. */
class RefusedApply extends Error {
  constructor(readonly refusal: ApplyRefusal) {
    super(refusal.message);
  }
}

function writeOption(conditionKey: string, option: TriageOption): Applied {
  const before = judgeCondition(conditionKey);
  if (before.within_tolerance) throw new RefusedApply({ code: "already_agrees", message: "the check already agrees: nothing to fix" });
  // An option of facts guards each fact itself (`expect_current`): another fact set meanwhile moves the count, not this fix.
  const factsOnly = option.actions.length > 0 && option.actions.every(isFactAction);
  if (option.proof && !factsOnly && !sameDiff(before.diff, option.proof.before_diff)) {
    throw new RefusedApply({
      code: "changed_since",
      message: `the difference is ${before.diff} now, ${option.proof.before_diff} when the fix was proven: something changed since`,
    });
  }
  const writes: ConditionFixWrite[] = [];
  const facts: ConditionFactWrite[] = [];
  for (const a of option.actions) {
    if (isFactAction(a)) {
      const out = writeFactAction(a);
      if (!out.ok) throw new RefusedApply(out.refusal);
      facts.push(out.write);
      continue;
    }
    const currency = a.body.currency;
    if (typeof currency !== "string") throw new RefusedApply({ code: "invalid_action", message: "an action states no currency" });
    if (movementExists(a.account_id, a.expect_absent, currency)) {
      throw new RefusedApply({
        code: "already_booked",
        message: `a ${a.expect_absent.flow_kind} of ${a.expect_absent.amount} on ${a.expect_absent.occurred_on} is already on account ${a.account_id}`,
      });
    }
    const out = createMovementForAccount(a.account_id, a.body);
    if (!out.ok) throw new RefusedApply({ code: "refused_write", message: out.error });
    writes.push({ movement_id: out.id, ...out.write });
  }
  const after = judgeCondition(conditionKey);
  if (!optionProofCloses(option, { before_diff: before.diff, after_diff: after.diff, within_tolerance: after.within_tolerance })) {
    throw new RefusedApply({ code: "does_not_close", message: `the fix leaves a difference of ${after.diff}` });
  }
  return { writes, facts, before, after };
}

function optionOf(f: ConditionFindingDto, optionId: TriageOptionId): TriageOption {
  const option = f.options.find((o) => o.id === optionId);
  if (!option) throw new InputError(`finding ${f.id} has no option ${optionId}`, 404);
  if (f.verdict !== "data_fix" || option.actions.length === 0) throw new InputError(`option ${optionId} of finding ${f.id} writes nothing`, 409);
  return option;
}

/**
 * Applies (or previews) one option. Refusals come back as values: the user route answers 409 with
 * them, the automatic path demotes the kind.
 */
export function applyFindingOption(
  findingId: number,
  optionId: TriageOptionId,
  opts: { dryRun: boolean; by: "user" | "auto" },
  now: Date
): { ok: true; response: ConditionFindingApplyResponse } | { ok: false; refusal: ApplyRefusal } {
  const f = findingById(findingId);
  const option = optionOf(f, optionId);
  if (f.applied_at != null) return { ok: false, refusal: { code: "already_applied", message: `finding ${f.id} was applied ${f.applied_at}` } };
  if (f.dismissed_at != null) return { ok: false, refusal: { code: "dismissed", message: `finding ${f.id} was set aside` } };
  if (openEpisode(f.condition_key)?.episode_message_id !== f.episode_message_id) {
    return { ok: false, refusal: { code: "episode_closed", message: `the condition of finding ${f.id} is no longer open` } };
  }
  if (!opts.dryRun && blockingQuestionsUnanswered(f)) {
    return { ok: false, refusal: { code: "question_unanswered", message: "a question blocks this fix until it is answered" } };
  }
  const run = (): Applied => writeOption(f.condition_key, option);
  // Resolved before anything is written: a key naming no broker must not leave a fix applied and unconfirmable.
  const confirmUnit = opts.dryRun ? null : confirmingUnitOf(f.condition_key);
  try {
    if (opts.dryRun) {
      const r = rolledBack(run);
      return { ok: true, response: response(true, r, findingById(f.id)) };
    }
    const r = db.transaction(() => {
      const applied = run();
      const rec = db.prepare(`INSERT INTO condition_fix_movements (finding_id, movement_id, written_json) VALUES (?, ?, ?)`);
      for (const w of applied.writes) rec.run(f.id, w.movement_id, JSON.stringify(w));
      recordFactWrites(f.id, applied.facts);
      const result = {
        movement_ids: applied.writes.map((w) => w.movement_id),
        ...(applied.facts.length > 0 ? { facts: applied.facts.map((w) => ({ action_kind: w.action_kind, subject: w.subject })) } : {}),
      };
      db.prepare(
        `UPDATE condition_findings SET applied_option = ?, applied_at = datetime('now'), applied_by = ?, applied_result_json = ? WHERE id = ?`
      ).run(optionId, opts.by, JSON.stringify(result), f.id);
      return applied;
    })();
    if (confirmUnit) enqueueIngestUnitRun(confirmUnit.poll, confirmUnit.unit, now);
    return { ok: true, response: response(false, r, findingById(f.id)) };
  } catch (err) {
    if (err instanceof RefusedApply) return { ok: false, refusal: err.refusal };
    throw err;
  }
}

function response(dryRun: boolean, r: Applied, finding: ConditionFindingDto): ConditionFindingApplyResponse {
  return {
    dry_run: dryRun,
    writes: dryRun ? r.writes.map((w) => ({ ...w, movement_id: null })) : r.writes,
    facts: r.facts,
    proof: { before_diff: r.before.diff, after_diff: r.after.diff, within_tolerance: r.after.within_tolerance },
    finding,
  };
}

/** The user's Apply / Preview: a refusal is a 409 naming why. A failed live proof sends the kind back to asking. */
export function applyFindingByUser(findingId: number, optionId: TriageOptionId, dryRun: boolean, now: Date): ConditionFindingApplyResponse {
  const out = applyFindingOption(findingId, optionId, { dryRun, by: "user" }, now);
  if (out.ok) return out.response;
  demoteOnFailedProof(findingId, optionId, out.refusal);
  throw new InputError(out.refusal.message, 409, { code: out.refusal.code });
}

/** Only a fix that would not close the difference is a failed proof; a movement booked meanwhile is the benign overnight case. */
const PROOF_FAILURES = new Set(["does_not_close"]);

function demoteOnFailedProof(findingId: number, optionId: TriageOptionId, refusal: ApplyRefusal): void {
  if (!PROOF_FAILURES.has(refusal.code)) return;
  const pattern = findingById(findingId).options.find((o) => o.id === optionId)?.pattern;
  if (pattern) demotePattern(pattern, `the live proof of finding ${findingId} failed (${refusal.code})`);
}

/**
 * On receipt of a finding (§4.4): applies it on its own when its kind is automatic and every rule
 * holds. Returns what happened, for the worker's log. `enabled` overrides the
 * `CONDITION_TRIAGE_AUTO_APPLY` flag: the demo's generated history replays a setup that has it on.
 */
export function maybeAutoApply(findingId: number, now: Date, opts: { enabled?: boolean } = {}): string {
  const f = findingById(findingId);
  const inputs = autoApplyInputs(now);
  const decision = mayAutoApply(f, listFixPatterns(), { ...inputs, enabled: opts.enabled ?? inputs.enabled, minorOf: toMinorIn });
  if (!decision.apply) return `not applied automatically: ${decision.why}`;
  const out = applyFindingOption(findingId, decision.option.id, { dryRun: false, by: "auto" }, now);
  if (!out.ok) {
    demoteOnFailedProof(findingId, decision.option.id, out.refusal);
    return `automatic apply refused: ${out.refusal.message}`;
  }
  const sentence = [
    ...out.response.writes.map(
      (w) => `${w.flow_kind ?? "movement"} ${w.amount} ${w.currency.toUpperCase()}${w.units != null ? ` · ${w.units} units` : ""} on ${w.occurred_on}`
    ),
    ...out.response.facts.map((w) => `${w.action_kind === "dj1929_interest_payer_set" ? "interest payer" : "issuer address"} of ${w.subject} set`),
  ].join("; ");
  insertAppMessage("notification", `Fixed automatically: ${f.condition_key}`, sentence, { jobId: f.job_id });
  return `applied automatically: ${sentence}`;
}

const writtenSchema = z
  .object({
    movement_id: z.number().int().positive(),
    account_id: z.number().int().positive(),
    occurred_on: z.string(),
    flow_kind: z.string().nullable(),
    amount: z.number(),
    currency: z.string(),
    units: z.number().nullable(),
  })
  .strict();

type MovementNow = {
  account_id: number | null;
  from_account_id: number | null;
  to_account_id: number | null;
  occurred_on: string;
  flow_kind: string | null;
  amount_minor: number;
  currency: string;
  units_delta: number | null;
};

/** Whether the movement is still what the fix wrote. */
function asWritten(w: MovementCreateWrite, m: MovementNow): boolean {
  const touches = m.account_id === w.account_id || m.from_account_id === w.account_id || m.to_account_id === w.account_id;
  return (
    touches &&
    m.occurred_on === w.occurred_on &&
    (m.flow_kind ?? null) === w.flow_kind &&
    m.currency === w.currency &&
    Math.abs(m.amount_minor) === Math.abs(toMinorIn(w.amount, w.currency)) &&
    (m.units_delta ?? null) === w.units
  );
}

/**
 * Undo (§4.4): deletes the movements the fix wrote when each is still on file as written and nothing
 * but the fix's own record names it; else 409 and the user undoes it by hand. Demotes the kind.
 */
export function undoFinding(findingId: number): ConditionFindingDto {
  const f = findingById(findingId);
  if (f.applied_at == null) throw new InputError(`finding ${f.id} was not applied`, 409, { code: "not_applied" });
  if (f.undone_at != null) throw new InputError(`finding ${f.id} was already undone`, 409, { code: "already_undone" });
  const appliedJson = (db.prepare(`SELECT applied_result_json FROM condition_findings WHERE id = ?`).get(f.id) as { applied_result_json: string })
    .applied_result_json;
  const written = parseJsonWith(appliedResultSchema, appliedJson, `condition_findings ${f.id} applied_result`).movement_ids;
  const facts = factWritesOf(f.id);
  if (!factWritesIntact(facts)) {
    throw new InputError(`a fact the fix set changed since: undo by hand`, 409, { code: "changed_since" });
  }
  const kept = db.prepare(`SELECT movement_id, written_json FROM condition_fix_movements WHERE finding_id = ?`).all(f.id) as {
    movement_id: number;
    written_json: string;
  }[];
  if (kept.length !== written.length) {
    throw new InputError(`${written.length - kept.length} movement(s) the fix wrote are gone already: undo by hand`, 409, { code: "changed_since" });
  }
  const read = db.prepare(
    `SELECT account_id, from_account_id, to_account_id, occurred_on, flow_kind, amount_minor, currency, units_delta FROM movements WHERE id = ?`
  );
  for (const k of kept) {
    const w = parseJsonWith(writtenSchema, k.written_json, `condition_fix_movements ${f.id}/${k.movement_id}`);
    const m = read.get(k.movement_id) as MovementNow | undefined;
    if (!m || !asWritten(w, m)) {
      throw new InputError(`movement ${k.movement_id} changed since the fix wrote it: undo by hand`, 409, { code: "changed_since" });
    }
    const others = movementRecordsNaming(k.movement_id).filter((t) => t !== "condition_fix_movements");
    if (others.length > 0) throw new InputError(`movement ${k.movement_id} is named by ${others.join(", ")}: undo by hand`, 409, { code: "referenced" });
    const mirror = db.prepare(`SELECT 1 FROM movement_mirror_merges WHERE transfer_movement_id = ? LIMIT 1`).get(k.movement_id);
    if (mirror) throw new InputError(`movement ${k.movement_id} is a mirror conversion now: undo by hand`, 409, { code: "referenced" });
  }
  db.transaction(() => {
    deleteFixMovements(f.id);
    restoreFactWrites(facts);
    db.prepare(`UPDATE condition_findings SET undone_at = datetime('now') WHERE id = ?`).run(f.id);
  })();
  const pattern = appliedPatternOf(f);
  if (pattern) demotePattern(pattern, `finding ${f.id}'s fix was undone`);
  return findingById(f.id);
}

/** The broker a triaged key is about. */
function brokerOfKey(key: string): CashCheckedBroker {
  const parts = key.split(":");
  if (key.startsWith("broker-holding:")) {
    if (parts[1] === "fintual" || parts[1] === "racional") return parts[1];
  } else if (key.startsWith("broker-balance:")) {
    const accountId = Number(parts[1]);
    const currency = parts[2];
    for (const b of CASH_CHECKED_BROKERS) {
      if (currency && accountOrNull(() => brokerCashAccountIdIn(b, currency)) === accountId) return b;
    }
  }
  throw new Error(`condition ${key} names no broker`);
}

/**
 * The unit run that reads the broker again, so the check confirms the fix in minutes (§3.4); null
 * for a key no broker read confirms (a fact fix on a reminder's check) and for a broker no unit reads
 * (IBKR: its next read confirms it).
 */
const CONFIRMING_UNIT: Record<CashCheckedBroker, { poll: "hourly" | "nightly"; unit: string } | null> = {
  fintual: { poll: "hourly", unit: "fintual-wallet" },
  racional: { poll: "nightly", unit: "racional" },
  ibkr: null,
};

function confirmingUnitOf(key: string): { poll: "hourly" | "nightly"; unit: string } | null {
  if (!key.startsWith("broker-holding:") && !key.startsWith("broker-balance:")) return null;
  return CONFIRMING_UNIT[brokerOfKey(key)];
}

/**
 * The worker's proof on its work copy (§3.3): the option's actions written and judged, then rolled
 * back. Takes the option before it has a proof; a refusal (an action the hand-entry path refuses, a
 * movement already booked) comes back as `{ proof: null, refusal }` and the option is kept as text.
 */
export function proveOption(
  conditionKey: string,
  option: TriageOption
): { proof: { before_diff: number; after_diff: number; within_tolerance: boolean } | null; refusal: ApplyRefusal | null } {
  const unproven: TriageOption = { ...option, proof: null };
  let before: JudgeReading | null = null;
  try {
    const r = rolledBack(() => {
      before = judgeCondition(conditionKey);
      return writeOption(conditionKey, unproven);
    });
    return { proof: { before_diff: r.before.diff, after_diff: r.after.diff, within_tolerance: r.after.within_tolerance }, refusal: null };
  } catch (err) {
    if (!(err instanceof RefusedApply)) throw err;
    if (err.refusal.code === "does_not_close" && before != null) {
      const after = rolledBack(() => {
        for (const a of option.actions) {
          if (isFactAction(a)) {
            const out = writeFactAction(a);
            if (!out.ok) throw new Error(out.refusal.message);
            continue;
          }
          const out = createMovementForAccount(a.account_id, a.body);
          if (!out.ok) throw new Error(out.error);
        }
        return judgeCondition(conditionKey);
      });
      return { proof: { before_diff: (before as JudgeReading).diff, after_diff: after.diff, within_tolerance: false }, refusal: null };
    }
    return { proof: null, refusal: err.refusal };
  }
}
