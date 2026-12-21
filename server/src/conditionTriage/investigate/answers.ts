/**
 * The user's answers in the investigation (docs/condition-triage-plan.md §3.6). An answer is the
 * user's own text about real data, so before it reaches a synthetic prompt it is scrubbed like the
 * reproduction itself (§2.4): each real figure, day, symbol and text of the slice is replaced by the
 * reference the bundle shows for it (`{M2}`, `{A1}`) or shifted onto the reproduction's calendar; an
 * answer that still holds a figure the slice does not explain (a balance, an account number) cannot
 * be scrubbed and is left out, with a note. Pure over its inputs.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { diffDescription, sliceRefs } from "./bundle.js";
import { sliceTexts } from "./leakCheck.js";
import { sameQuestion, type KeyAnswer } from "./explain.js";
import type { ConditionSlice } from "./slice.js";
import { sliceOpening } from "./sliceShape.js";

/** An answer as the prompt shows it, or why it is left out. */
export type ScrubbedAnswer = { id: number; question: string | null; answer: string } | { id: number; dropped: string };

const DAY = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
/** A written number: digits with optional thousands marks and a decimal part, either convention. */
const NUMBER = /(?<![\w.,])-?\d[\d.,]*(?![\w])/g;

/** The readings a written number can have: «1.234,5» and «1,234.5» both, «33,1» as 33.1. */
function readings(token: string): number[] {
  const t = token.replace(/[.,]$/, "");
  const out = new Set<number>();
  const plain = Number(t);
  if (Number.isFinite(plain)) out.add(plain);
  const comma = Number(t.replace(/\./g, "").replace(",", "."));
  if (/^-?\d{1,3}(\.\d{3})*(,\d+)?$|^-?\d+(,\d+)?$/.test(t) && Number.isFinite(comma)) out.add(comma);
  const period = Number(t.replace(/,/g, ""));
  if (/^-?\d{1,3}(,\d{3})*(\.\d+)?$|^-?\d+(\.\d+)?$/.test(t) && Number.isFinite(period)) out.add(period);
  return [...out];
}

/** A figure small and whole enough to say nothing about the data («2 buys», «twice on the 3rd»). */
function harmless(token: string): boolean {
  return /^-?\d{1,2}$/.test(token.replace(/[.,]$/, ""));
}

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-9);
}

/** The slice's figures, each with the reference of the first row that shows it. */
function figureRefs(real: ConditionSlice): { value: number; ref: string }[] {
  const out: { value: number; ref: string }[] = [];
  const push = (value: number | null | undefined, ref: string) => {
    if (value != null && value !== 0) out.push({ value: Math.abs(value), ref });
  };
  push(real.diff, "diff");
  real.movements.forEach((m, i) => [m.effect, m.amount, m.counter_amount, m.units_delta, m.held_before].forEach((v) => push(v, `M${i + 1}`)));
  real.reads.forEach((r, i) => [r.stated, r.app, r.diff].forEach((v) => push(v, `R${i + 1}`)));
  real.list_problems.forEach((p, i) => {
    push(p.problem.booked_units, `L${i + 1}`);
    if (p.problem.listed) [p.problem.listed.amount, p.problem.listed.units, p.problem.listed.counter_amount].forEach((v) => push(v, `L${i + 1}`));
  });
  push(sliceOpening(real), "diff");
  return out;
}

/**
 * The slice's texts and symbol, each with the reference that names it. A finding's question is the
 * model's text with each `{ref}` written out as the real row's description (`mapFinding`), so those
 * descriptions come first: the question goes back to the references it was asked in.
 */
function textRefs(real: ConditionSlice): { text: string; ref: string }[] {
  const out: { text: string; ref: string }[] = [
    ...sliceRefs(real).map((r) => ({ text: r.describe, ref: r.ref })),
    { text: diffDescription(real), ref: "diff" },
    ...real.accounts.map((a, i) => ({ text: a.name, ref: `A${i + 1}` })),
  ];
  if (real.family === "broker-holding:") {
    const holder = real.accounts.findIndex((a) => a.id === real.holder);
    out.push({ text: real.symbol, ref: holder >= 0 ? `A${holder + 1}` : "diff" });
  }
  real.movements.forEach((m, i) => {
    if (m.note != null && m.note.length >= 6) out.push({ text: m.note, ref: `M${i + 1}` });
  });
  real.list_problems.forEach((p, i) => {
    for (const t of [p.problem.listed?.title, p.problem.listed?.list_id, p.problem.why]) if (t != null && t.length >= 6) out.push({ text: t, ref: `L${i + 1}` });
  });
  // Longest first, so a name that contains another is replaced whole.
  return out.sort((a, b) => b.text.length - a.text.length);
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `text` with the slice's values replaced, or why it cannot be sent: a figure of three or more
 * digits, or with decimals, that is not one of the slice's; or a slice text still present.
 */
export function scrubText(text: string, real: ConditionSlice, shiftDays: number): { text: string } | { dropped: string } {
  let out = text;
  for (const { text: t, ref } of textRefs(real)) {
    const pattern = t.length < 6 ? new RegExp(`\\b${escape(t)}\\b`, "gi") : new RegExp(escape(t), "gi");
    out = out.replace(pattern, `{${ref}}`);
  }
  // Days move onto the reproduction's calendar, and are held aside while figures are read.
  const days: string[] = [];
  out = out.replace(DAY, (d) => {
    days.push(addDaysIso(d, shiftDays));
    // A placeholder without digits, so no figure reading touches it.
    return `\u0000${"x".repeat(days.length)}\u0000`;
  });
  const figures = figureRefs(real);
  let unexplained: string | null = null;
  out = out.replace(NUMBER, (token: string) => {
    const hit = figures.find((f) => readings(token).some((r) => near(Math.abs(r), f.value)));
    if (hit) return `{${hit.ref}}`;
    if (!harmless(token)) unexplained ??= token;
    return token;
  });
  out = out.replace(/\u0000(x+)\u0000/g, (_m, xs: string) => days[xs.length - 1] ?? "");
  if (unexplained != null) return { dropped: "it holds a figure the investigation cannot replace" };
  const lower = out.toLowerCase();
  if (sliceTexts(real).some((t) => lower.includes(t.toLowerCase()))) return { dropped: "it holds a text the investigation cannot replace" };
  return { text: out };
}

/** The answers as a synthetic prompt may show them (scrubbed, or left out with why). */
export function scrubAnswers(answers: readonly KeyAnswer[], real: ConditionSlice, shiftDays: number): ScrubbedAnswer[] {
  return answers.map((a) => {
    const answer = scrubText(a.answer, real, shiftDays);
    if ("dropped" in answer) return { id: a.id, dropped: answer.dropped };
    if (a.question == null) return { id: a.id, question: null, answer: answer.text };
    const question = scrubText(a.question, real, shiftDays);
    if ("dropped" in question) return { id: a.id, dropped: `the question it answers: ${question.dropped}` };
    return { id: a.id, question: question.text, answer: answer.text };
  });
}

/** The questions of a finding without those already answered on the key (by their text). */
export function withoutAnswered<Q extends { text: string }>(questions: readonly Q[], answers: readonly KeyAnswer[]): Q[] {
  return questions.filter((q) => !answers.some((a) => a.question != null && sameQuestion(a.question, q.text)));
}
