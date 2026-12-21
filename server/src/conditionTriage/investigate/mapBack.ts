/**
 * The model's answer and its map back (docs/condition-triage-plan.md §3.1). The model answers about
 * the reproduction, in the bundle's references, never in values: its texts carry no digit outside a
 * `{ref}` (a synthetic figure means nothing on the real ledger), a fix it proposes is «book the
 * listed movement L<n>», and a transient finding says in how many days the broker should agree.
 * `mapFinding` turns that into a finding about the real rows: each `{ref}` becomes the real row's
 * description, each evidence ref its real `table:id`, each listed booking the action the list's
 * import would write (`listedMissingAction`). An option whose reference does not map is kept as
 * text. A violated rule throws `ModelAnswerRefused` (the worker asks once more, then gives up).
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import type { TriageEvidence, TriageOption, TriageReproduction } from "nw-tracker-contracts/requests/conditionFindings";
import type { ListedAccounts } from "../../fintualWalletListApply.js";
import { listedMissingAction } from "./explain.js";
import type { FindingDraft } from "./rulesDraft.js";
import { diffDescription, sliceRefs } from "./bundle.js";
import { MODEL_REF, type ModelFinding } from "./modelAnswer.js";
import { readTable, sliceBroker } from "./sliceShape.js";
import type { ConditionSlice } from "./slice.js";

/** An answer that breaks a rule the schema cannot state. */
export class ModelAnswerRefused extends Error {}

/**
 * Replaces each `{ref}` of `text` by the real row's description; a digit outside braces is refused.
 * A description opens with its own «the», so the model's «the {M1}» keeps one.
 */
export function resolveText(text: string, describe: (ref: string) => string, what: string): string {
  const outside = text.replace(/\{[^{}]*\}/g, "");
  if (/\d/.test(outside)) throw new ModelAnswerRefused(`${what} states a figure outside a reference: «${text.slice(0, 80)}»`);
  return text.replace(/(\b[Tt]he\s+)?\{([^{}]*)\}/g, (_m, article: string | undefined, ref: string, at: number, whole: string) => {
    const d = describe(ref.trim());
    if (article != null) return /^the\s/.test(d) ? `${article}${d.slice(4)}` : `${article}${d}`;
    // A description opening a sentence opens with a capital.
    return /^\s*$|[.!?]\s+$/.test(whole.slice(0, at)) ? d.charAt(0).toUpperCase() + d.slice(1) : d;
  });
}

/** `t` within `max` characters: cut at the last word that fits, closed by «…». */
export function clipText(t: string, max: number): string {
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export type MapContext = {
  real: ConditionSlice;
  /** The Fintual wallet and peso balance (a listed booking's legs); null on a broker with no list import. */
  fintual: Omit<ListedAccounts, "stock"> | null;
  /** The verified reproduction the model saw; null when it saw the real slice (`disclosure: "real"`, §2.5). */
  reproduction: TriageReproduction | null;
  model: string;
};

/** The model's answer about the reproduction, as a finding about the real slice. */
export function mapFinding(answer: ModelFinding, ctx: MapContext): FindingDraft {
  const { real } = ctx;
  const refs = new Map(sliceRefs(real).map((r) => [r.ref, r]));
  const describe = (ref: string): string => {
    if (ref === "diff") return diffDescription(real);
    const r = refs.get(ref);
    if (r == null) throw new ModelAnswerRefused(`unknown reference {${ref}}`);
    return r.describe;
  };
  const text = (t: string, what: string) => resolveText(t, describe, what);
  // Expanded references lengthen a text: each is clipped to its field's limit in the finding.
  const note = (t: string, what: string) => clipText(text(t, what), 300);

  const evidence: TriageEvidence[] = answer.evidence.map((e, i) => {
    if (e.kind === "file") {
      if (!/^[A-Za-z0-9_./-]+$/.test(e.ref) || e.ref.includes("..")) throw new ModelAnswerRefused(`evidence ${i + 1}: not a repository path`);
      return { kind: "file", ref: e.ref, note: note(e.note, `evidence ${i + 1}`) };
    }
    if (e.kind === "hypothesis" && e.ref === "") return { kind: "hypothesis", ref: "", note: note(e.note, `evidence ${i + 1}`) };
    if (!MODEL_REF.test(e.ref)) throw new ModelAnswerRefused(`evidence ${i + 1}: «${e.ref.slice(0, 20)}» is not a reference`);
    const r = e.ref === "diff" ? null : refs.get(e.ref);
    if (e.ref !== "diff" && r == null) throw new ModelAnswerRefused(`evidence ${i + 1}: unknown reference ${e.ref}`);
    // The difference is the newest read's.
    const ref = r == null ? `${readTable(real)}:${real.reads.at(-1)?.id ?? 0}` : `${r.table}:${r.id}`;
    return { kind: e.kind, ref, note: note(e.note, `evidence ${i + 1}`) };
  });

  const options: TriageOption[] = answer.options.map((o) => {
    let actions: TriageOption["actions"] = [];
    if (answer.verdict === "data_fix" && o.book_listed != null && ctx.fintual != null && sliceBroker(real) === "fintual") {
      const index = Number(o.book_listed.slice(1)) - 1;
      const listed = real.list_problems[index]?.problem;
      if (listed?.kind === "listed_missing" && listed.listed != null) {
        actions = [listedMissingAction(listed.listed, { ...ctx.fintual, stock: real.family === "broker-holding:" ? real.holder : null })];
      }
    }
    return {
      id: o.id,
      label: clipText(text(o.label, `option ${o.id} label`), 120),
      why: clipText(text(o.why, `option ${o.id} why`), 400),
      actions,
      code_pointers:
        answer.verdict === "code_bug" ? o.code_pointers.map((p) => ({ file: p.file, ...(p.line == null ? {} : { line: p.line }), change: clipText(p.change, 400) })) : [],
      pattern: null,
      proof: null,
    };
  });

  const newestDay = real.reads.at(-1)?.day;
  if (answer.verdict === "transient" && (answer.expect_by_days == null || newestDay == null)) {
    throw new ModelAnswerRefused("a transient answer says in how many days the broker should agree");
  }
  return {
    verdict: answer.verdict,
    confidence: answer.confidence,
    summary: clipText(text(answer.summary, "summary"), 800),
    evidence,
    options: answer.verdict === "transient" || answer.verdict === "unknown" ? [] : options,
    questions: answer.questions.map((q) => ({
      id: q.id,
      text: clipText(text(q.text, `question ${q.id}`), 300),
      choices: q.choices.map((c) => clipText(text(c, `question ${q.id} choice`), 80)),
      blocks: q.blocks,
    })),
    missing_evidence: answer.missing_evidence == null ? null : clipText(text(answer.missing_evidence, "missing evidence"), 400),
    expect_by: answer.verdict === "transient" && newestDay != null && answer.expect_by_days != null ? addDaysIso(newestDay, answer.expect_by_days) : null,
    disclosure: ctx.reproduction == null ? "real" : "synthetic",
    reproduced: ctx.reproduction == null ? null : true,
    reproduction: ctx.reproduction,
    model: ctx.model,
  };
}
