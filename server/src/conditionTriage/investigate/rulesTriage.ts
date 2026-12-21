/**
 * A condition's coded rules as the triage runs them (docs/condition-triage-plan.md §3.1): the
 * family's rules on the key, with the user's answers on it, as of `now`, and each fix they propose
 * proved on the database open here. Read by the worker's child on its work copy and by the demo's
 * generated triage history on the demo database: one path, so the demo shows what the rules decide.
 */
import { optionProofCloses } from "nw-tracker-contracts/triageActions";
import type { TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { accountOrNull, brokerCashAccountIdIn, fintualClpBalanceAccountId, fintualUsdAccountId } from "../../brokerAdapter.js";
import { proveOption } from "../apply.js";
import { familyRules } from "../families/index.js";
import { answersOfKey, findingById } from "../findings.js";
import type { KeyAnswer, ListedAccountsByBroker } from "./explain.js";
import type { FindingDraft } from "./rulesDraft.js";

/** The user's answers on a key, each with the text of the question it answers (§3.6). */
export function keyAnswers(key: string): KeyAnswer[] {
  return answersOfKey(key).map((a) => {
    const question = a.finding_id == null || a.question_id == null ? null : (findingById(a.finding_id).questions.find((q) => q.id === a.question_id)?.text ?? null);
    return { id: a.id, finding_id: a.finding_id, question_id: a.question_id, answer: a.answer, question };
  });
}

/** Each option that writes, proved here; an action the app refuses is not offered (the option stays as text). */
export function proveOptions(key: string, options: readonly TriageOption[]): { options: TriageOption[]; refusals: string[] } {
  const refusals: string[] = [];
  const proved = options.map((o) => {
    if (o.actions.length === 0) return o;
    const r = proveOption(key, o);
    if (r.proof != null) return { ...o, proof: r.proof };
    refusals.push(`option ${o.id}: ${r.refusal?.message ?? "refused"}`);
    return { ...o, actions: [], pattern: null, proof: null };
  });
  return { options: proved, refusals };
}

/**
 * The brokers whose movement list the rules book from, with the accounts it books on: Fintual's
 * dollar wallet and peso balance, IBKR's dollar cash. Racional is left out: its list is booked by
 * its own crawl import. A broker the database has no wallet of is absent.
 */
export function listedAccountsByBroker(): ListedAccountsByBroker {
  const out: ListedAccountsByBroker = {};
  const fintual = accountOrNull(fintualUsdAccountId);
  if (fintual != null) out.fintual = { broker: "fintual", wallet: fintual, pesoBalance: accountOrNull(fintualClpBalanceAccountId) };
  const ibkr = accountOrNull(() => brokerCashAccountIdIn("ibkr", "usd"));
  if (ibkr != null) out.ibkr = { broker: "ibkr", wallet: ibkr, pesoBalance: null };
  return out;
}

export type RulesTriage = {
  /** The rules' finding, its fixes proved; null when no rule decides or a fix's proof does not close. */
  draft: FindingDraft | null;
  answers_seen: number[];
  answers: KeyAnswer[];
  /** What a rule would need to decide the family (the «no coded rule fits» finding says it). */
  missing_evidence: string;
};

/** The family's coded rules on the key as of `now`. The rules post only a fix their proof closes; anything less goes on (to the reproduction, or no finding). */
export function rulesTriage(key: string, windowDays: number, now: Date): RulesTriage {
  const answers = keyAnswers(key);
  const r = familyRules(key, windowDays, { now, answers, listed: listedAccountsByBroker() });
  let draft = r.rules?.draft ?? null;
  if (draft != null) {
    const proved = proveOptions(key, draft.options);
    const closes = draft.options.every((o, i) => o.actions.length === 0 || optionProofCloses(o, proved.options[i]?.proof ?? null));
    draft = closes ? { ...draft, options: proved.options } : null;
  }
  return { draft, answers_seen: draft == null ? [] : (r.rules?.answers_seen ?? []), answers, missing_evidence: r.missing_evidence };
}
