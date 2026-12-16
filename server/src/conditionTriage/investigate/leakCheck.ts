/**
 * The leak check (docs/condition-triage-plan.md §2.4): before a reproduction is sent, nothing of the
 * real slice may be in it. Two tests, both fail-closed:
 * - the planted slice holds none of the real figures, days or ticker (a synthesizer that copied a
 *   value instead of drawing one);
 * - no real text (account names, notes, list ids and titles, the problems' reasons; 6 characters
 *   or more) is in the reproduction file's bytes unless the synthetic person's own file already held
 *   it (a generic product name both share is no leak; a text the synthesis brought in is).
 */
import fs from "node:fs";
import { sliceNumbers } from "./synthesize.js";
import type { ConditionSlice } from "./slice.js";

const MIN_TEXT = 6;

/** The texts of the real slice a reproduction must not carry. */
export function sliceTexts(slice: ConditionSlice): string[] {
  const out = new Set<string>();
  const add = (t: string | null | undefined) => {
    if (t != null && t.length >= MIN_TEXT) out.add(t);
  };
  for (const a of slice.accounts) add(a.name);
  for (const m of slice.movements) add(m.note);
  for (const p of slice.list_problems) {
    add(p.problem.why);
    add(p.problem.listed?.list_id);
    add(p.problem.listed?.title);
  }
  return [...out];
}

/** The values the planted slice shows (figures, days, ticker, texts). */
function plantedValues(s: ConditionSlice): { numbers: number[]; days: string[]; texts: string[] } {
  const numbers = [s.diff, ...s.movements.flatMap((m) => [m.effect, m.amount, m.counter_amount ?? 0, m.units_delta ?? 0])];
  numbers.push(...s.reads.flatMap((r) => [r.stated, r.app, r.diff]));
  numbers.push(...s.list_problems.flatMap((p) => [p.problem.booked_units ?? 0, p.problem.listed?.amount ?? 0, p.problem.listed?.units ?? 0]));
  const days = [...s.movements.map((m) => m.occurred_on), ...s.reads.map((r) => r.day), ...s.list_problems.map((p) => p.problem.listed?.occurred_on ?? "")];
  const texts = [...s.accounts.map((a) => a.name), ...s.list_problems.map((p) => p.problem.listed?.title ?? "")];
  if (s.family === "broker-holding:") texts.push(s.symbol);
  return { numbers: numbers.filter((n) => n !== 0), days: days.filter((d) => d !== ""), texts };
}

/**
 * What of the real slice the planted one shows (empty: clean). A text the synthetic person already
 * held (`heldByBase`: its broker wallet, reused by the synthesis) is not the synthesis's doing. Pure.
 */
export function plantedLeaks(real: ConditionSlice, planted: ConditionSlice, heldByBase: (text: string) => boolean): string[] {
  const leaks: string[] = [];
  const realNumbers = sliceNumbers(real);
  const realDays = new Set([...real.movements.map((m) => m.occurred_on), ...real.reads.map((r) => r.day)]);
  const realTexts = new Set(sliceTexts(real));
  if (real.family === "broker-holding:") realTexts.add(real.symbol);
  const values = plantedValues(planted);
  for (const n of values.numbers) if (realNumbers.has(n)) leaks.push(`figure ${n}`);
  for (const d of values.days) if (realDays.has(d)) leaks.push(`day ${d}`);
  for (const t of values.texts) if (realTexts.has(t) && !heldByBase(t)) leaks.push(`text «${t}»`);
  return leaks;
}

/** Whether a database file (and its write-ahead log) holds `text`, as bytes. */
export function fileHolds(file: string): (text: string) => boolean {
  const bytes = fs.readFileSync(file);
  const wal = `${file}-wal`;
  const all = fs.existsSync(wal) ? Buffer.concat([bytes, fs.readFileSync(wal)]) : bytes;
  return (text) => all.indexOf(Buffer.from(text, "utf8")) >= 0;
}

/** Real texts found in `file` that `baseFile` (the synthetic person it was copied from) does not hold. */
export function fileLeaks(real: ConditionSlice, file: string, baseFile: string): string[] {
  const inFile = fileHolds(file);
  const inBase = fileHolds(baseFile);
  return sliceTexts(real)
    .filter((t) => inFile(t) && !inBase(t))
    .map((t) => `text in the file: «${t.slice(0, 40)}»`);
}

/**
 * The real slice's values a prepared code fix must not carry (§4.5 privacy scan): figures and ids
 * as written in code (three digits or more: shorter ones are everywhere in code), days, texts and
 * symbols. The shape `codeReview.ts`'s `privacyHits` searches.
 */
export function privacyTerms(real: ConditionSlice): { figures: string[]; days: string[]; ids: string[]; texts: string[]; symbols: string[] } {
  const digits = (s: string) => s.replace(/\D/g, "").length;
  const figures = new Set<string>();
  for (const n of sliceNumbers(real)) {
    const abs = Math.abs(n);
    for (const form of [String(abs), Number.isInteger(abs) ? null : abs.toFixed(2)]) if (form != null && digits(form) >= 3) figures.add(form);
  }
  const days = new Set<string>([...real.movements.map((m) => m.occurred_on), ...real.reads.map((r) => r.day)]);
  for (const p of real.list_problems) if (p.problem.listed) days.add(p.problem.listed.occurred_on);
  const ids = new Set<string>(
    [...real.accounts.map((a) => a.id), ...real.movements.map((m) => m.id), ...real.reads.map((r) => r.id), ...real.list_problems.map((p) => p.compare_id)]
      .map(String)
      .filter((s) => s.length >= 3)
  );
  const symbols = new Set<string>();
  if (real.family === "broker-holding:") symbols.add(real.symbol);
  for (const p of real.list_problems) if (p.problem.listed?.ticker) symbols.add(p.problem.listed.ticker);
  return { figures: [...figures], days: [...days], ids: [...ids], texts: sliceTexts(real), symbols: [...symbols] };
}
