/**
 * Readers of the bank notes test fixtures write by
 * hand: the facts a bank row's importer states as columns (`movementListingFacts.ts`,
 * `bankRowFacts.ts`), read back from the note's grammar as migrations 371 and 373 read the rows on
 * file. Runtime never reads a note (GUIDELINES.md «Free text is provenance, not state»).
 */
import type { MovementEvidence, MovementEvidenceKind } from "../flows/movementEvidence.js";

const DAILY_PREFIX = "import:cartola-partial|";

/** A note's prefix, ASCII case ignored. */
function hasPrefix(note: string, prefix: string): boolean {
  return note.slice(0, prefix.length).toLowerCase() === prefix;
}

const NOTE_KINDS: readonly (readonly [string, MovementEvidenceKind])[] = [
  ["import:cartola|anchor|", "cartola_anchor"],
  ["import:cartola|opening|", "cartola_anchor"],
  ["import:cartola-partial|", "daily_listing"],
  ["import:cartola|", "cartola"],
  ["import:santander-mail|", "mail_rebuilt"],
  ["import:mach-mail|", "mail_rebuilt"],
  ["import:bancochile-mail|", "mail_rebuilt"],
  ["import:fintual|", "broker_document"],
  ["import:racional", "broker_document"],
  ["import:buda|", "legacy_import"],
  ["import:excel|", "legacy_import"],
  ["import:dap|", "legacy_import"],
];

/** The document a hand-written fixture's note names, as its importer would state it; null for plain text. */
export function noteEvidence(note: string): MovementEvidence | null {
  const kind = NOTE_KINDS.find(([prefix]) => hasPrefix(note, prefix))?.[1];
  if (kind == null) return null;
  return { kind, documentKey: kind === "cartola" || kind === "cartola_anchor" || kind === "daily_listing" ? note : null };
}

/** A daily-listing note's facts (`import:cartola-partial|<day>|<amount>|<description>[|doc:<n>]`), as the 2026-11 reader read them. */
export function dailyNoteFacts(
  note: string
): { bank_day: string; amount: number; description: string; document_no: string } | null {
  if (!hasPrefix(note, DAILY_PREFIX)) return null;
  const rest = note.slice(DAILY_PREFIX.length);
  const firstBar = rest.indexOf("|");
  if (firstBar < 0) return null;
  const day = rest.slice(0, firstBar).trim();
  const afterDate = rest.slice(firstBar + 1);
  const secondBar = afterDate.indexOf("|");
  if (secondBar < 0) return null;
  const amountText = afterDate.slice(0, secondBar).trim();
  const amount = Number(amountText);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || amountText === "" || !Number.isFinite(amount)) return null;
  let tail = afterDate.slice(secondBar + 1).trim();
  let document_no = "";
  const docMatch = tail.match(/\|doc:([^|]+)$/);
  if (docMatch) {
    document_no = docMatch[1]!.trim();
    tail = tail.slice(0, docMatch.index).trim();
  }
  return { bank_day: day, amount, description: tail.replace(/\s+/g, " ").trim(), document_no };
}

const CARTOLA_PREFIX = "import:cartola|";

/** A cartola note's facts (`import:cartola|<month>|<branch>|<description>[|doc:<n>]|on:…|amt:…|idx:…`). */
export function cartolaNoteFacts(note: string): { period_month: string; description: string; document_no: string } | null {
  if (!hasPrefix(note, CARTOLA_PREFIX)) return null;
  const period = note.split("|")[1]?.trim() ?? "";
  if (!/^\d{4}-\d{2}$/.test(period)) return null;
  const fragment = descriptionFragment(note);
  return { period_month: period, description: stripTrailingTags(fragment), document_no: documentFragment(note, fragment) ?? "" };
}

function descriptionFragment(note: string): string {
  const rest = note.slice(CARTOLA_PREFIX.length);
  const firstBar = rest.indexOf("|");
  if (firstBar < 0) return rest.trim();
  const afterPeriod = rest.slice(firstBar + 1);
  const secondBar = afterPeriod.indexOf("|");
  if (secondBar < 0) return afterPeriod.trim();
  return afterPeriod.slice(secondBar + 1).trim();
}

function documentFragment(note: string, fragment: string): string | null {
  const docInDesc = fragment.match(/\|doc:([^|]+)$/);
  if (docInDesc) return docInDesc[1]!.trim() || null;
  const idx = note.lastIndexOf("|doc:");
  if (idx < 0) return null;
  const tail = note.slice(idx + "|doc:".length);
  const end = tail.search(/\|(on:|amt:|idx:)/);
  const doc = (end >= 0 ? tail.slice(0, end) : tail).trim();
  return doc.length > 0 ? doc : null;
}

function stripTrailingTags(desc: string): string {
  let d = desc.trim();
  for (;;) {
    const m = /\|(doc:[^|]*|on:\d{4}-\d{2}-\d{2}|amt:-?\d+|idx:\d+)$/.exec(d);
    if (!m) break;
    d = d.slice(0, m.index).trim();
  }
  return d;
}

/**
 * A cartola note's branch (its third field) and its identity — the day (`on:`), amount (`amt:`) and
 * position (`idx:`) its purchase key was built from — as the 2026-11 readers read them; no identity
 * when any of the three is missing (the key reader then keyed the row by its id).
 */
export function cartolaPlaceFacts(note: string): { branch: string; identity: { on: string; amt: string; position: number } | null } {
  const on = note.match(/\|on:([^|]+)/)?.[1]?.trim();
  const amt = note.match(/\|amt:([^|]+)/)?.[1]?.trim();
  const idx = note.match(/\|idx:(\d+)/)?.[1];
  return { branch: note.split("|")[2] ?? "", identity: on && amt != null && idx != null ? { on, amt, position: Number(idx) } : null };
}

/** A mail-written row's description, as `cartolaDescriptionFromNote` read it. */
export function mailDescription(note: string): string {
  const mail = /^import:(?:santander|mach|bancochile)-mail\|[^|]*\|(.*)$/.exec(note);
  return mail ? mail[1]!.trim() : note;
}

/** A ledger anchor's description, as `cartolaDescriptionFromNote` read it (the field after its month). */
export function anchorDescription(note: string): string {
  const rest = note.slice("import:cartola|".length);
  const firstBar = rest.indexOf("|");
  if (firstBar < 0) return rest;
  const afterPeriod = rest.slice(firstBar + 1);
  const secondBar = afterPeriod.indexOf("|");
  if (secondBar < 0) return afterPeriod.trim();
  let desc = afterPeriod.slice(secondBar + 1).trim();
  if (desc.startsWith("doc:")) desc = "";
  for (;;) {
    const m = /\|(doc:[^|]*|on:\d{4}-\d{2}-\d{2}|amt:-?\d+|idx:\d+)$/.exec(desc);
    if (!m) break;
    desc = desc.slice(0, m.index).trim();
  }
  return desc;
}
