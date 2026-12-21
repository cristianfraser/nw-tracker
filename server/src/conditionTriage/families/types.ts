/**
 * What a condition family's module gives the triage (docs/everything-attention-plan.md §4.1): the
 * slice its rules read, the rules themselves, and, where the family has them, the judge a data fix
 * is proven with and the synthesizer a reproduction is planted with. Which families exist and how
 * far each is triaged is the contracts' `TRIAGE_FAMILY_SPECS`; `families/index.ts` maps a family to
 * its module.
 */
import type { KeyAnswer, ListedAccountsByBroker } from "../investigate/explain.js";
import type { RulesFinding } from "../investigate/rulesDraft.js";
import type { Synthesis } from "../investigate/synthesize.js";

export type JudgeReading = {
  /** App − broker, in the check's unit (the currency, or shares). */
  diff: number;
  within_tolerance: boolean;
  /** The read judged (its row id), so the apply can tell a newer read arrived. */
  read_id: number;
};

/**
 * What the rules may read besides the slice: the user's answers on the key, per broker the accounts
 * a listed movement books on, and the instant the triage looks (its «today»: never the wall clock, so
 * a run replayed as of another day — the demo's generated history — reads that day).
 */
export type RulesContext = {
  now: Date;
  answers: readonly KeyAnswer[];
  /** A broker is absent when the database has no wallet of it, or its list books nothing by rule. */
  listed: ListedAccountsByBroker;
};

export type TriageFamilyModule<S> = {
  /** The rows the family's check depends on, from `windowDays` back where the family has a window, as of `now`. Throws when the key's state is not on file. */
  cutSlice: (key: string, windowDays: number, now: Date) => S;
  /** The coded rules: a finding when one decides, else null. */
  explain: (slice: S, ctx: RulesContext) => RulesFinding | null;
  /** What a rule would need to decide this family, said by the «no coded rule fits» finding. */
  missingEvidence: string;
  /** The check's own reading of the ledger now: a data fix is proven by it. */
  judge?: (key: string) => JudgeReading;
  /** Plants the slice's shape in the open (synthetic) database: tier `synthetic` only. */
  synthesize?: (slice: S, seed: number) => Synthesis;
  /** A key of the family set aside on its stored state (an `error:` signature of the triage worker). */
  neverTriaged?: (key: string) => boolean;
};
