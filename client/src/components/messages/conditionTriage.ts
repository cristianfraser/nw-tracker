import type {
  ConditionFactWrite,
  ConditionFindingApplyResponse,
  ConditionFindingDto,
  ConditionTriageState,
} from "nw-tracker-contracts/dto/conditionFindings";
import { isFactAction, optionProofCloses } from "nw-tracker-contracts/triageActions";
import type {
  TriageAction,
  TriageFactAction,
  TriageFixPattern,
  TriageOption,
  TriageOptionId,
  TriageQuestion,
  TriageVerdict,
} from "nw-tracker-contracts/requests/conditionFindings";
import { formatGroupedDecimal, formatMoney, formatInstrumentUnits } from "../../format";
import type { StatusTone } from "../ui/OpenRows";

/** What a triage helper needs of `i18n.t` (a test hands in the real one). */
export type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * The word beside a condition's title (docs/condition-triage-plan.md §3.5): the job's state while it
 * waits or runs, else «Needs your input» when the investigator asked something or two options each
 * close the difference, else the verdict. A finding older than the newest notification is muted and
 * says so.
 */
export interface TriageStatus {
  tone: StatusTone;
  /** The i18n key of the word itself. */
  key: string;
  older: boolean;
}

const VERDICT_STATUS: Record<TriageVerdict, { tone: StatusTone; key: string }> = {
  data_fix: { tone: "active", key: "activity.triage.status.dataFix" },
  code_bug: { tone: "bad", key: "activity.triage.status.codeBug" },
  transient: { tone: "muted", key: "activity.triage.status.transient" },
  unknown: { tone: "muted", key: "activity.triage.status.unknown" },
};

/** A verdict's word and tone, as beside a condition's title. */
export function verdictStatus(verdict: TriageVerdict): { tone: StatusTone; key: string } {
  return VERDICT_STATUS[verdict];
}

/** The questions of a finding the user has not answered yet. */
export function unansweredQuestions(finding: ConditionFindingDto): TriageQuestion[] {
  return finding.questions.filter((q) => !finding.answered_question_ids.includes(q.id));
}

/** The options whose proof closes the difference (an option of facts: leaves fewer problems). */
export function closingOptions(finding: ConditionFindingDto): TriageOption[] {
  return finding.options.filter((o) => optionProofCloses(o, o.proof));
}

/** Whether the finding waits for the user: an unanswered question, or a choice between options that each close the difference. */
export function needsInput(finding: ConditionFindingDto): boolean {
  return unansweredQuestions(finding).length > 0 || closingOptions(finding).length >= 2;
}

export function triageStatus(finding: ConditionFindingDto | null, triage: ConditionTriageState): TriageStatus | null {
  if (triage === "running") return { tone: "active", key: "activity.triage.status.investigating", older: false };
  if (triage === "queued") return { tone: "muted", key: "activity.triage.status.queued", older: false };
  if (!finding || finding.dismissed_at != null) return null;
  if (finding.stale) {
    const base = needsInput(finding) ? { tone: "muted" as const, key: "activity.triage.status.needsInput" } : VERDICT_STATUS[finding.verdict];
    return { tone: "muted", key: base.key, older: true };
  }
  if (needsInput(finding)) return { tone: "active", key: "activity.triage.status.needsInput", older: false };
  return { ...VERDICT_STATUS[finding.verdict], older: false };
}

/**
 * Apply is enabled only after a preview of this option that closes the difference, with no
 * blocking question unanswered, while nothing was ever applied and the finding stands (§3.5).
 */
export function canApply(
  finding: ConditionFindingDto,
  optionId: TriageOptionId,
  preview: ConditionFindingApplyResponse | undefined
): boolean {
  // Applied once (undone or not) is settled: the server refuses a second apply.
  if (finding.dismissed_at != null || finding.applied_at != null) return false;
  const option = finding.options.find((o) => o.id === optionId);
  if (option == null || isByHandOption(finding, option)) return false;
  if (preview == null || !preview.dry_run) return false;
  if (!optionProofCloses(option, preview.proof)) return false;
  return !unansweredQuestions(finding).some((q) => q.blocks);
}

/** The i18n key of a kind of fix. */
export const FIX_PATTERN_KEY: Record<TriageFixPattern, string> = {
  "broker.listed_missing": "activity.triage.patterns.brokerListedMissing",
  "dj1929.interest_payer_from_file": "activity.triage.patterns.dj1929InterestPayerFromFile",
  "dj1929.issuer_from_file": "activity.triage.patterns.dj1929IssuerFromFile",
};

function textOf(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function numberOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * One action as a sentence: «Create on ZZ (against Broker USD): 2096-01-14 · Stock buy 0,0215 ZZ ·
 * US$12,34», built from the action's structured fields and the finding's account labels through i18n
 * and the shared formatters. A field the body lacks reads «—» (the model's body is not validated field
 * by field).
 */
export function actionSentence(
  action: TriageAction,
  accounts: ConditionFindingDto["accounts"],
  t: Translate,
  hasKey: (key: string) => boolean
): string {
  if (isFactAction(action)) return factSentence(action.kind, factSubject(action), action.expect_current, action.value, t);
  const body = action.body;
  const label = (id: number) => accounts.find((a) => a.id === id)?.name ?? t("activity.triage.action.accountId", { id });
  const ticker = accounts.find((a) => a.id === action.account_id)?.ticker ?? null;
  const counterpart = numberOf(body.counterpart_account_id);
  const date = textOf(body.occurred_on) ?? "—";
  const flowKind = textOf(body.flow_kind);
  const kindKey = flowKind != null ? `panelAccounts.flowKinds.${flowKind}` : null;
  const kind = flowKind == null ? "—" : kindKey != null && hasKey(kindKey) ? t(kindKey) : flowKind;
  const amount = numberOf(body.amount);
  const currency = textOf(body.currency);
  const money = amount != null && currency != null ? formatMoney({ value: amount, currency }) : "—";
  const units = numberOf(body.units_delta) ?? numberOf(body.unit_amount);
  const unitsText = units == null ? "" : `${formatInstrumentUnits(Math.abs(units), "shares")}${ticker != null ? ` ${ticker}` : ""}`;
  return t(units != null ? "activity.triage.action.createUnits" : "activity.triage.action.create", {
    account: label(action.account_id),
    against: counterpart != null ? t("activity.triage.action.against", { account: label(counterpart) }) : "",
    date,
    kind,
    units: unitsText,
    amount: money,
  });
}

function factSubject(a: TriageFactAction): string {
  return a.kind === "dj1929_interest_payer_set" ? a.payer_key : a.ticker;
}

/** A fact's value in one line: «name · tax id · country», «domicile · city»; «—» for none on file. */
function factValueText(value: TriageFactAction["value"] | null): string {
  if (value == null) return "—";
  if ("domicile" in value) return `${value.domicile} · ${value.city}`;
  return [value.name, value.tax_id ?? "—", value.country].join(" · ");
}

/**
 * One fact a fix sets, as a sentence: «Interest payer broker:zz: — → ZZ LLC · 00-0000000 · US»,
 * «Issuer of ZZ: — → 1 Example Plaza · Springfield».
 */
export function factSentence(
  kind: TriageFactAction["kind"],
  subject: string,
  before: TriageFactAction["value"] | null,
  after: TriageFactAction["value"],
  t: Translate
): string {
  const key = kind === "dj1929_interest_payer_set" ? "activity.triage.action.interestPayer" : "activity.triage.action.issuer";
  return t(key, { subject, before: factValueText(before), after: factValueText(after) });
}

/** A fact the apply route reports (Preview or Apply), as a sentence. */
export function factWriteSentence(w: ConditionFactWrite, t: Translate): string {
  return factSentence(w.action_kind, w.subject, w.before, w.after, t);
}

/**
 * A by-hand option (docs/everything-attention-plan.md §5.3): a data fix with no action, done by the
 * person. It shows «By hand» instead of Preview and Apply, and is never applied by the app.
 */
export function isByHandOption(finding: Pick<ConditionFindingDto, "verdict">, option: Pick<TriageOption, "actions">): boolean {
  return finding.verdict === "data_fix" && option.actions.length === 0;
}

/** The proof of an option in words: it closes the difference, or what it leaves (an option of facts: the problems it clears). */
export function proofLine(option: TriageOption, t: Translate): string {
  if (option.proof == null) return t("activity.triage.option.noProof");
  if (option.actions.length > 0 && option.actions.every(isFactAction)) {
    return t("activity.triage.option.proofFacts", {
      before: formatGroupedDecimal(option.proof.before_diff, 0, 0),
      after: formatGroupedDecimal(option.proof.after_diff, 0, 0),
    });
  }
  if (option.proof.within_tolerance) return t("activity.triage.option.proofCloses");
  return t("activity.triage.option.proofLeaves", { amount: formatGroupedDecimal(Math.abs(option.proof.after_diff), 0, 6) });
}

/**
 * The brief «Copy brief for Claude Code» puts on the clipboard (§4.2): which finding and option, the
 * pointers, and what to do with them. It carries no amount, name or symbol from the data: the
 * session on the laptop fetches the evidence from the home server itself. English by design: it is
 * a prompt for the coding session, not UI copy.
 */
export function codeFixBrief(finding: ConditionFindingDto, option: TriageOption): string {
  const pointers = option.code_pointers.map((p) => `- ${p.file}${p.line != null ? `:${p.line}` : ""}: ${p.change}`);
  return [
    `Condition triage finding #${finding.id} on condition ${finding.condition_key}: a code bug.`,
    `Chosen option ${option.id}: ${option.label}`,
    "",
    "Where to look:",
    ...(pointers.length > 0 ? pointers : ["- (the finding names no file)"]),
    "",
    "What to do:",
    `1. Fetch the evidence from GET /api/conditions/${finding.condition_key}/findings on the home server (finding #${finding.id}).`,
    "2. Write a failing test first, with a synthetic fixture.",
    "3. Keep amounts, names and symbols out of code, tests and the commit message: the repository is public (GUIDELINES.md, Testing).",
    "4. Fix it the usual way: a commit on main, the test gate, the deploy. The check's next read decides whether it is fixed.",
  ].join("\n");
}
