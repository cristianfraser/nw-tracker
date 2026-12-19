/**
 * A triage fix that sets a fact instead of writing a movement (docs/condition-triage-plan.md §4.1):
 * a DJ 1929 interest payer (`dj1929InterestPayers.ts`) or an instrument's issuer address
 * (`instrumentIssuers.ts`), as a broker's own 1929 file prints it. Each goes in through the fact's
 * own setter, which validates it; the fix keeps the value before and after (`condition_fix_facts`),
 * so an Undo puts the old one back only while the fact is still what the fix wrote.
 */
import type { ConditionFactWrite } from "nw-tracker-contracts/dto";
import { factActionSubject, type TriageFactAction } from "nw-tracker-contracts/requests/conditionFindings";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { db } from "../db.js";
import { deleteDj1929InterestPayer, dj1929InterestPayer, setDj1929InterestPayer } from "../dj1929InterestPayers.js";
import { deleteInstrumentIssuer, instrumentIssuer, setInstrumentIssuer } from "../instrumentIssuers.js";

type FactValue = TriageFactAction["value"];
type FactKind = TriageFactAction["kind"];

const interestPayerValueSchema = z.object({ name: z.string(), tax_id: z.string().nullable(), country: z.string() }).strict();
const issuerValueSchema = z.object({ domicile: z.string(), city: z.string() }).strict();

/** The subject as the fact's table keys it (a ticker upper-cased). */
function storedSubject(kind: FactKind, subject: string): string {
  return kind === "instrument_issuer_set" ? subject.trim().toUpperCase() : subject;
}

/** The fact on file now, in the action's value shape, or null when none is. */
export function currentFact(kind: FactKind, subject: string): FactValue | null {
  if (kind === "dj1929_interest_payer_set") {
    const p = dj1929InterestPayer(subject);
    return p ? { name: p.name, tax_id: p.taxId, country: p.country } : null;
  }
  const i = instrumentIssuer(subject);
  return i ? { domicile: i.domicile, city: i.city } : null;
}

/** Two values of one fact are the same (field by field; null only equals null). */
export function sameFact(a: FactValue | null, b: FactValue | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.join() !== kb.join()) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return ka.every((k) => ra[k] === rb[k]);
}

/** Sets the action's fact through its setter (which throws on text the file cannot carry). Returns before and after, as stored. */
function setFact(kind: FactKind, subject: string, value: FactValue): { before: FactValue | null; after: FactValue } {
  const before = currentFact(kind, subject);
  if (kind === "dj1929_interest_payer_set") {
    const v = interestPayerValueSchema.parse(value);
    const r = setDj1929InterestPayer(subject, { name: v.name, taxId: v.tax_id, country: v.country });
    return { before, after: { name: r.after.name, tax_id: r.after.taxId, country: r.after.country } };
  }
  const v = issuerValueSchema.parse(value);
  const r = setInstrumentIssuer(subject, v.domicile, v.city);
  return { before, after: { domicile: r.after.domicile, city: r.after.city } };
}

export type FactGuardRefusal = { code: "changed_since" | "refused_write"; message: string };

/**
 * Writes one fact action: its guard first (the fact must still be `expect_current`), then the
 * setter. A refusal comes back as a value; the caller rolls back.
 */
export function writeFactAction(a: TriageFactAction): { ok: true; write: ConditionFactWrite } | { ok: false; refusal: FactGuardRefusal } {
  const subject = factActionSubject(a);
  const now = currentFact(a.kind, subject);
  if (!sameFact(now, a.expect_current)) {
    return {
      ok: false,
      refusal: { code: "changed_since", message: `${subject}'s ${factLabel(a.kind)} changed since the fix was proposed` },
    };
  }
  try {
    const { before, after } = setFact(a.kind, subject, a.value);
    return { ok: true, write: { action_kind: a.kind, subject: storedSubject(a.kind, subject), before, after } };
  } catch (e) {
    return { ok: false, refusal: { code: "refused_write", message: e instanceof Error ? e.message : String(e) } };
  }
}

function factLabel(kind: FactKind): string {
  return kind === "dj1929_interest_payer_set" ? "interest payer" : "issuer address";
}

/** Keeps what an applied fix set, for its Undo. */
export function recordFactWrites(findingId: number, writes: readonly ConditionFactWrite[]): void {
  const ins = db.prepare(
    `INSERT INTO condition_fix_facts (finding_id, action_kind, subject, before_json, after_json) VALUES (?, ?, ?, ?, ?)`
  );
  for (const w of writes) ins.run(findingId, w.action_kind, w.subject, w.before == null ? null : JSON.stringify(w.before), JSON.stringify(w.after));
}

const factKindSchema = z.enum(["dj1929_interest_payer_set", "instrument_issuer_set"]);
const factValueSchema = z.union([interestPayerValueSchema, issuerValueSchema]);

/** The facts a fix set, as kept. */
export function factWritesOf(findingId: number): ConditionFactWrite[] {
  const rows = db
    .prepare(`SELECT action_kind, subject, before_json, after_json FROM condition_fix_facts WHERE finding_id = ? ORDER BY rowid`)
    .all(findingId) as { action_kind: string; subject: string; before_json: string | null; after_json: string }[];
  return rows.map((r) => ({
    action_kind: factKindSchema.parse(r.action_kind),
    subject: r.subject,
    before: r.before_json == null ? null : parseJsonWith(factValueSchema, r.before_json, `condition_fix_facts ${findingId}/${r.subject} before`),
    after: parseJsonWith(factValueSchema, r.after_json, `condition_fix_facts ${findingId}/${r.subject} after`),
  }));
}

/** Every fact the fix set is still what it wrote. */
export function factWritesIntact(writes: readonly ConditionFactWrite[]): boolean {
  return writes.every((w) => sameFact(currentFact(w.action_kind, w.subject), w.after));
}

/** Puts back what was on file before the fix (removes the fact when there was none). The caller checked it is intact. */
export function restoreFactWrites(writes: readonly ConditionFactWrite[]): void {
  for (const w of writes) {
    if (w.before == null) {
      if (w.action_kind === "dj1929_interest_payer_set") deleteDj1929InterestPayer(w.subject);
      else deleteInstrumentIssuer(w.subject);
    } else {
      setFact(w.action_kind, w.subject, w.before);
    }
  }
}
