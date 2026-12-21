/**
 * The cheap hypotheses (docs/condition-triage-plan.md §2.1 step 4): coded explanations of a slice,
 * tried before any reproduction or model. Pure over the slice. Each names an explanation class (the
 * verdict signature carries it, so a reproduction must land in the same class) and, when one listed
 * movement explains the whole difference, the data fix as the broker list's own import would book
 * it (`listedMovementInsert`): that finding is the rules' (`model: "rules"`,
 * `disclosure: "none"`) and carries the `broker.listed_missing` pattern (§4.4).
 */
import type { ConditionFindingSubmit, TriageAction, TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { listedMovementInsert, type ListedAccounts } from "../../fintualWalletListApply.js";
import type { MovementInsert } from "../../movementWrites.js";
import type { CashCheckedBroker } from "nw-tracker-contracts";
import type { BrokerListedMovement } from "../brokerListCompares.js";
import { readTable, sliceBroker } from "./sliceShape.js";
import type { ConditionSlice, SliceListProblem, SliceMovement } from "./slice.js";

/** Why the ledger and the broker part, as far as the coded hypotheses see. */
export const EXPLANATION_CLASSES = ["listed_missing", "ledger_movement", "split", "units_gap", "read_day", "indeterminate", "open_line", "none"] as const;
export type ExplanationClass = (typeof EXPLANATION_CLASSES)[number];

/** A finding without the fields the worker adds (the condition's episode, the job, the snapshot). */
export type FindingDraft = Omit<ConditionFindingSubmit, "condition_key" | "episode_message_id" | "basis_message_id" | "job_id" | "snapshot_at" | "answers_seen">;

export type Explanation = {
  class: ExplanationClass;
  /** The listed movements whose booking closes the difference (one: the rule's fix). */
  missing: SliceListProblem[];
  /** Ledger movements whose own figure equals the difference (one booked twice? one the broker does not have?). */
  matching_movements: SliceMovement[];
};

/** Two figures equal within the check's tolerance. */
const near = (a: number, b: number, tolerance: number): boolean => Math.abs(a - b) <= tolerance;

/** A listed movement's effect on the judged figure (shares of the symbol, or the cash account's cash). */
function listedEffect(slice: ConditionSlice, l: BrokerListedMovement): number | null {
  if (slice.family === "broker-holding:") {
    if (l.ticker !== slice.symbol || l.units == null) return null;
    if (l.kind === "buy") return Math.abs(l.units);
    if (l.kind === "sell") return -Math.abs(l.units);
    return null;
  }
  if (l.currency !== slice.currency) return null;
  if (l.kind === "buy" || l.kind === "withdrawal" || l.kind === "fee" || l.kind === "portfolio_cash_withdrawal") return -Math.abs(l.amount);
  if (l.kind === "sell" || l.kind === "dividend" || l.kind === "interest" || l.kind === "deposit") return Math.abs(l.amount);
  return null;
}

/** The slice's explanation: which hypothesis accounts for the difference app − broker. */
export function explainSlice(slice: ConditionSlice): Explanation {
  // The bank cupo: a feed stating another close is no comparison; else one open line the bank does not count.
  if (slice.family === "bank-cupo:") {
    if (slice.reads.at(-1)?.status === "indeterminate") return { class: "indeterminate", missing: [], matching_movements: [] };
    const equal = slice.within_tolerance ? [] : slice.movements.filter((m) => near(m.effect, slice.diff, slice.tolerance));
    return equal.length === 1 ? { class: "open_line", missing: [], matching_movements: equal } : { class: "none", missing: [], matching_movements: [] };
  }
  // A bank reads its balance at login: the ledger already counts that day's later movements.
  if (slice.family === "bank-balance:") {
    const newest = slice.reads.at(-1);
    const sameDay = newest == null ? [] : slice.movements.filter((m) => m.occurred_on === newest.day && m.effect !== 0);
    const sum = sameDay.reduce((s, m) => s + m.effect, 0);
    if (sameDay.length > 0 && !slice.within_tolerance && near(sum, slice.diff, slice.tolerance)) return { class: "read_day", missing: [], matching_movements: sameDay };
  }
  const missing = slice.list_problems.filter((p) => {
    if (p.problem.kind !== "listed_missing" || p.problem.listed == null) return false;
    const effect = listedEffect(slice, p.problem.listed);
    // Booking it moves the app's figure by `effect`; it closes the gap when app + effect = broker.
    return effect != null && near(slice.diff + effect, 0, slice.tolerance);
  });
  const matching = slice.movements.filter((m) => m.flow_kind !== "stock_split" && near(m.effect, slice.diff, slice.tolerance));
  const cls: ExplanationClass =
    missing.length > 0
      ? "listed_missing"
      : matching.length > 0
        ? "ledger_movement"
        : slice.family === "broker-holding:" && slice.split_ratio != null
          ? "split"
          : slice.list_problems.some((p) => p.problem.kind === "units_differ")
            ? "units_gap"
            : "none";
  return { class: cls, missing, matching_movements: matching };
}

/** The create-route body that books `insert`, entered on `accountId` (the stock account of a trade). */
function createBody(insert: MovementInsert, accountId: number): Record<string, unknown> {
  const common = {
    occurred_on: insert.occurredOn,
    amount: insert.amount,
    currency: insert.currency,
    flow_kind: insert.flowKind,
    ...(insert.note == null ? {} : { note: insert.note }),
    ...(insert.unitsDelta == null ? {} : { units_delta: Number(insert.unitsDelta) }),
  };
  if ("accountId" in insert) {
    if (insert.accountId !== accountId) throw new Error(`explain: a single-leg row of account ${insert.accountId} entered on ${accountId}`);
    return common;
  }
  const counterpartRole = insert.fromAccountId === accountId ? "to" : insert.toAccountId === accountId ? "from" : null;
  if (counterpartRole == null) throw new Error(`explain: account ${accountId} is no leg of the row`);
  return {
    ...common,
    counterpart_account_id: counterpartRole === "to" ? insert.toAccountId : insert.fromAccountId,
    counterpart_role: counterpartRole,
    ...(insert.counterAmount == null ? {} : { counter_amount: insert.counterAmount, counter_currency: insert.counterCurrency }),
  };
}

/** The action that books one listed movement as the list's import would have. */
export function listedMissingAction(listed: BrokerListedMovement, accounts: ListedAccounts): TriageAction {
  const insert = listedMovementInsert(
    {
      movement_id: listed.list_id,
      kind: listed.kind,
      ticker: listed.ticker,
      occurred_on: listed.occurred_on,
      amount: listed.amount,
      units: listed.units,
      title: listed.title ?? `${listed.kind} ${listed.ticker ?? listed.currency}`,
      counter: listed.counter_amount == null || listed.counter_currency == null ? null : { amount: listed.counter_amount, currency: listed.counter_currency },
    },
    accounts
  );
  const accountId = "accountId" in insert ? insert.accountId : accounts.stock ?? insert.toAccountId;
  return {
    kind: "movement_create",
    account_id: accountId,
    body: createBody(insert, accountId),
    expect_absent: { occurred_on: insert.occurredOn, flow_kind: insert.flowKind ?? "", amount: Math.abs(insert.amount) },
  };
}

/** One answer on the key, with the text of the question it answers (null for a free note). */
export type KeyAnswer = { id: number; finding_id: number | null; question_id: string | null; answer: string; question: string | null };

/** Two question texts are one question when they read the same, spacing and case aside. */
export function sameQuestion(a: string, b: string): boolean {
  const n = (q: string) => q.trim().replace(/\s+/g, " ").toLowerCase();
  return n(a) === n(b);
}

/** The name a finding's text gives the broker. */
const BROKER_NAME: Record<CashCheckedBroker, string> = { fintual: "Fintual", racional: "Racional", ibkr: "IBKR" };

/** The rules' question when several listed movements each close the difference (§3.6: asked once). */
export function whichListedQuestion(broker: CashCheckedBroker): string {
  return `${BROKER_NAME[broker]} lists more than one movement the ledger lacks, and booking any one of them closes the difference. Which one did you make?`;
}

/** A listed movement as a choice: kind, day and size, as the list states them. */
function choiceOf(l: BrokerListedMovement): string {
  const size = l.units != null ? `${l.units} ${l.ticker ?? ""}`.trim() : `${l.amount} ${l.currency}`;
  return `${l.kind} of ${l.occurred_on}, ${size}`.slice(0, 80);
}

/** Per broker, the accounts a listed movement books on (the stock account is the slice's). */
export type ListedAccountsByBroker = Partial<Record<CashCheckedBroker, Omit<ListedAccounts, "stock">>>;

/** The rules' finding and the answers it took into account (`answers_seen`). */
export type RulesFinding = { draft: FindingDraft; answers_seen: number[] };

/**
 * The rules' finding, when the broker's list explains the whole difference; else null (the worker
 * reproduces and may ask the model). One listed movement that closes it is the fix. Two to four are
 * a question (which one?), asked once: an answer naming one of them makes that one the fix; any
 * other answer («Other…», a note) goes on to the investigation with the answers. `listed` names,
 * per broker, the wallet and peso balance a listed movement books on (the slice's stock account is
 * the holder); a broker without them (Racional: its list is booked by its own crawl import) gets no
 * rule.
 */
export function rulesFinding(
  slice: ConditionSlice,
  explanation: Explanation,
  listed: ListedAccountsByBroker,
  answers: readonly KeyAnswer[] = []
): RulesFinding | null {
  const broker = sliceBroker(slice);
  const accounts = broker == null ? undefined : listed[broker];
  if (broker == null || accounts == null || explanation.class !== "listed_missing") return null;
  const name = BROKER_NAME[broker];
  const question = whichListedQuestion(broker);
  const stock = slice.family === "broker-holding:" ? slice.holder : null;
  const candidates = explanation.missing.filter((p) => p.problem.listed != null && bookedFromTheList(p.problem.listed, { ...accounts, stock }));
  if (candidates.length !== explanation.missing.length || candidates.length === 0 || candidates.length > 4) return null;
  if (candidates.length === 1) {
    const only = candidates[0];
    return only == null ? null : { draft: listedFix(slice, only, { ...accounts, stock }, null), answers_seen: [] };
  }
  const answered = answers.filter((a) => a.question != null && sameQuestion(a.question, question));
  const newest = answered.at(-1);
  if (newest != null) {
    const chosen = candidates.find((p) => p.problem.listed != null && sameQuestion(choiceOf(p.problem.listed), newest.answer));
    return chosen == null ? null : { draft: listedFix(slice, chosen, { ...accounts, stock }, newest.answer), answers_seen: [newest.id] };
  }
  return {
    draft: {
      verdict: "unknown",
      confidence: "medium",
      summary: `${name}'s list has ${candidates.length} movements the ledger lacks, and booking any one of them closes the difference.`,
      evidence: [
        ...candidates.map((p) => ({ kind: "row" as const, ref: `broker_list_compares:${p.compare_id}`, note: `listed_missing: ${p.problem.why}`.slice(0, 300) })),
        ...newestReadEvidence(slice),
      ],
      options: [],
      questions: [
        {
          id: "q1",
          text: question,
          choices: candidates.flatMap((p) => (p.problem.listed == null ? [] : [choiceOf(p.problem.listed)])),
          blocks: true,
        },
      ],
      missing_evidence: null,
      expect_by: null,
      disclosure: "none",
      reproduced: null,
      reproduction: null,
      model: "rules",
    },
    answers_seen: [],
  };
}

function newestReadEvidence(slice: ConditionSlice): FindingDraft["evidence"] {
  return slice.reads.slice(-1).map((r) => ({ kind: "read" as const, ref: `${readTable(slice)}:${r.id}`, note: `status ${r.status}, streak ${r.streak}` }));
}

/** The data fix booking one listed movement; `chosen` is the user's answer that picked it, if any. */
function listedFix(slice: ConditionSlice, missing: SliceListProblem, accounts: ListedAccounts, chosen: string | null): FindingDraft {
  const name = BROKER_NAME[accounts.broker];
  const listed = missing.problem.listed;
  if (listed == null) throw new Error("listedFix: a problem without its listed movement");
  const option: TriageOption = {
    id: "a",
    label: `Book the listed ${listed.kind} of ${listed.occurred_on}`,
    why:
      chosen == null
        ? `${name} lists this movement and the ledger does not have it; booking it as the list's import does closes the difference.`
        : `You answered that you made this one («${chosen}»); booking it as the list's import does closes the difference.`.slice(0, 400),
    actions: [listedMissingAction(listed, accounts)],
    code_pointers: [],
    pattern: "broker.listed_missing",
    proof: null,
  };
  return {
    verdict: "data_fix",
    confidence: "high",
    summary: `${name}'s list has ${/^[aeiou]/.test(listed.kind) ? "an" : "a"} ${listed.kind} on ${listed.occurred_on} that the ledger does not; it accounts for the whole difference.`,
    evidence: [
      { kind: "row", ref: `broker_list_compares:${missing.compare_id}`, note: `listed_missing: ${missing.problem.why}`.slice(0, 300) },
      ...newestReadEvidence(slice),
    ],
    options: [option],
    questions: [],
    missing_evidence: null,
    expect_by: null,
    disclosure: "none",
    reproduced: null,
    reproduction: null,
    model: "rules",
  };
}

/**
 * Whether the wallet list's own import would book `listed` with these accounts
 * (`listedMovementInsert`): interest always, a dollar purchase with its pesos and the peso
 * balance account, a trade or dividend only with its stock account (a balance slice has none: the
 * rule leaves a cash-side trade to the model). Withdrawals, fees and portfolio withdrawals are not
 * booked from the list.
 */
function bookedFromTheList(listed: BrokerListedMovement, accounts: ListedAccounts): boolean {
  switch (listed.kind) {
    case "interest":
      return true;
    case "deposit":
      return listed.counter_amount != null && listed.counter_currency != null && accounts.pesoBalance != null;
    case "buy":
    case "sell":
      return accounts.stock != null && listed.units != null;
    case "dividend":
      return accounts.stock != null;
    default:
      return false;
  }
}

