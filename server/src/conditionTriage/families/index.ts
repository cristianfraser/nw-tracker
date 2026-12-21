/**
 * The triage's family registry (docs/everything-attention-plan.md §4.1): which module investigates a
 * condition key. The families and their tiers are the contracts' `TRIAGE_FAMILY_SPECS`; this maps a
 * family to its server module (`families/<family>.ts`). A `rules` family without a module of its own
 * has no coded rule yet: every key of it gets the «no coded rule fits» finding.
 */
import {
  TRIAGE_FAMILY_SPECS,
  triageFamilyOf,
  triageFamilySpecOf,
  type TriageFamily,
  type TriageTier,
} from "nw-tracker-contracts/requests/conditionFindings";
import type { RulesFinding } from "../investigate/rulesDraft.js";
import type { ConditionSlice } from "../investigate/slice.js";
import type { Synthesis } from "../investigate/synthesize.js";
import { bankBalanceFamily } from "./bankBalance.js";
import { bankCupoFamily } from "./bankCupo.js";
import { brokerBalanceFamily } from "./brokerBalance.js";
import { brokerHoldingFamily } from "./brokerHolding.js";
import { brokerMailFamily } from "./brokerMail.js";
import { cardHistoryFamily } from "./cardHistory.js";
import { cacheWarmFamily } from "./cacheWarm.js";
import { checkFailedFamily } from "./checkFailed.js";
import { errorFamily } from "./error.js";
import { groceryReceiptFamily } from "./groceryReceipt.js";
import { ingestUnitFamily } from "./ingestUnit.js";
import { reminderFamily } from "./reminder.js";
import { schedulerRunFamily } from "./schedulerRun.js";
import type { JudgeReading, RulesContext, TriageFamilyModule } from "./types.js";

/** A family's module with its slice type left inside: what the worker's child and the server call. */
type FamilyEntry = {
  /** Cuts the key's slice and runs the rules on it. */
  rules: (key: string, windowDays: number, ctx: RulesContext) => RulesFinding | null;
  missingEvidence: string;
  judge: ((key: string) => JudgeReading) | null;
  synthesizes: boolean;
  neverTriaged: ((key: string) => boolean) | null;
};

function entry<S>(m: TriageFamilyModule<S>): FamilyEntry {
  return {
    rules: (key, windowDays, ctx) => m.explain(m.cutSlice(key, windowDays, ctx.now), ctx),
    missingEvidence: m.missingEvidence,
    judge: m.judge ?? null,
    synthesizes: m.synthesize != null,
    neverTriaged: m.neverTriaged ?? null,
  };
}

const MODULES: Partial<Record<TriageFamily, FamilyEntry>> = {
  "broker-holding:": entry(brokerHoldingFamily),
  "broker-balance:": entry(brokerBalanceFamily),
  "bank-balance:": entry(bankBalanceFamily),
  "bank-cupo:": entry(bankCupoFamily),
  "card-history:": entry(cardHistoryFamily),
  "error:": entry(errorFamily),
  "scheduler-run:": entry(schedulerRunFamily),
  "check-failed:": entry(checkFailedFamily),
  "cache-warm": entry(cacheWarmFamily),
  "grocery-receipt:": entry(groceryReceiptFamily),
  "ingest-unit:": entry(ingestUnitFamily),
  "reminder:": entry(reminderFamily),
  "broker-mail:": entry(brokerMailFamily),
};

/** The module of a family that has none of its own: no rule, so the «no coded rule fits» finding. */
function ruleless(family: TriageFamily): FamilyEntry {
  return {
    rules: () => null,
    missingEvidence: `A coded rule for ${family} that reads the rows its check stands on: the family has none yet.`.slice(0, 400),
    judge: null,
    synthesizes: false,
    neverTriaged: null,
  };
}

function familyEntry(family: TriageFamily): FamilyEntry {
  return MODULES[family] ?? ruleless(family);
}

/** Every family with its tier and whether its module synthesizes (the registry's own test reads it). */
export function triageFamilyRegistry(): { prefix: TriageFamily; tier: TriageTier; hasModule: boolean; synthesizes: boolean; hasJudge: boolean }[] {
  return TRIAGE_FAMILY_SPECS.map((s) => {
    const e = familyEntry(s.prefix);
    return { prefix: s.prefix, tier: s.tier, hasModule: MODULES[s.prefix] != null, synthesizes: e.synthesizes, hasJudge: e.judge != null };
  });
}

/**
 * How far the triage goes with this key: its family's tier, or `none` when no family claims it or
 * the family sets the key aside on its stored state (an `error:` signature of the triage worker).
 */
export function conditionTriageTier(key: string): TriageTier {
  const spec = triageFamilySpecOf(key);
  if (spec == null || spec.tier === "none") return "none";
  return familyEntry(spec.prefix).neverTriaged?.(key) === true ? "none" : spec.tier;
}

/** The family of a key the triage investigates. Throws for a key of tier `none`. */
function requireFamily(key: string): TriageFamily {
  const family = triageFamilyOf(key);
  if (family == null) throw new Error(`triage: no family investigates ${key}`);
  return family;
}

/** The rules' finding on a key (null: no rule decides), and what a rule would need to decide it. */
export function familyRules(key: string, windowDays: number, ctx: RulesContext): { rules: RulesFinding | null; missing_evidence: string } {
  const e = familyEntry(requireFamily(key));
  return { rules: e.rules(key, windowDays, ctx), missing_evidence: e.missingEvidence };
}

/** The family's judge on the ledger as it stands. Throws for a key whose family has no judge. */
export function judgeCondition(key: string): JudgeReading {
  const judge = familyEntry(requireFamily(key)).judge;
  if (judge == null) throw new Error(`judge: no judge for ${key}`);
  return judge(key);
}

/** The slice of a key: the families whose slices the reproduction, bundle and model read. Throws for any other family. */
export function cutSlice(key: string, windowDays: number): ConditionSlice {
  const family = requireFamily(key);
  if (family === "broker-holding:") return brokerHoldingFamily.cutSlice(key, windowDays);
  if (family === "broker-balance:") return brokerBalanceFamily.cutSlice(key, windowDays);
  if (family === "bank-balance:") return bankBalanceFamily.cutSlice(key, windowDays);
  if (family === "bank-cupo:") return bankCupoFamily.cutSlice(key, windowDays);
  throw new Error(`slice: no slice for ${key}`);
}

/** Plants the real slice's shape in the open (synthetic) database. Throws for a family with no synthesizer. */
export function synthesizeSlice(real: ConditionSlice, seed: number): Synthesis {
  if (real.family === "broker-holding:") return brokerHoldingFamily.synthesize(real, seed);
  if (real.family === "bank-balance:") return bankBalanceFamily.synthesize(real, seed);
  if (real.family === "bank-cupo:") return bankCupoFamily.synthesize(real, seed);
  throw new Error(`synthesize: no synthesizer for ${real.family}`);
}
