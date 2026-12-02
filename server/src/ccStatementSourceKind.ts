/**
 * What kind of document a `cc_statements` row is (`cc_statements.source_kind`, migration 274).
 * Readers read the column (or a row's `source_kind`) through these predicates; nothing tests a
 * `source_pdf` prefix. {@link ccStatementSourceKindOf} is the same classification for a source id
 * not stored yet (an incoming parsed record) — it must equal the migration's generated column,
 * which `ccStatementSourceKind.test.ts` checks row by row.
 */
import { isOpenWebPasteSource } from "./cards/openWebPasteSource.js";

export const CC_STATEMENT_SOURCE_KINDS = [
  "statement_pdf",
  "statement_json",
  "statement_other",
  "listing_open",
] as const;

export type CcStatementSourceKind = (typeof CC_STATEMENT_SOURCE_KINDS)[number];

/** SQL list of the bank-listing kinds, for `source_kind IN …` / `NOT IN …`. */
export const LISTING_SOURCE_KINDS_SQL = "('listing_open')";

/** The kind a source id names (for a record not stored yet; stored rows carry the column). */
export function ccStatementSourceKindOf(sourcePdf: string | null | undefined): CcStatementSourceKind {
  const t = String(sourcePdf ?? "").trim();
  if (isOpenWebPasteSource(t)) return "listing_open";
  if (t.startsWith("import:web-paste")) throw unmadeListingSource(t);
  if (t.startsWith("import:santander-json|")) return "statement_json";
  if (t.startsWith("import:") || t === "") return "statement_other";
  return "statement_pdf";
}

/** The migration's column still computes `listing_other` for a web-paste source that is no open bucket; no writer makes one. */
function unmadeListingSource(sourcePdf: string): Error {
  return new Error(
    `cc_statements source «${sourcePdf}» is a web-paste source that is not an open bucket (import:web-paste|open|<YYYY-MM>|<currency>); no writer makes one — fix the statement's source_pdf`
  );
}

function requireKind(kind: string | null | undefined): CcStatementSourceKind {
  if (kind === "listing_other") {
    throw new Error(
      "cc_statements.source_kind «listing_other»: a statement whose source_pdf is a web-paste source that is no open bucket (import:web-paste|open|<YYYY-MM>|<currency>); no writer makes one — find it with `WHERE source_kind = 'listing_other'` and fix its source_pdf"
    );
  }
  if (!(CC_STATEMENT_SOURCE_KINDS as readonly string[]).includes(String(kind))) {
    throw new Error(`cc_statements.source_kind «${kind}» is not a known kind — select the column`);
  }
  return kind as CcStatementSourceKind;
}

/** A bank listing (an open bucket), not a statement. */
export function isListingSourceKind(kind: string | null | undefined): boolean {
  const k = requireKind(kind);
  return k === "listing_open";
}

/** A statement the bank issued (PDF, JSON or rebuilt), as opposed to a bank listing. */
export function isStatementSourceKind(kind: string | null | undefined): boolean {
  return !isListingSourceKind(kind);
}

/** A statement from the PDF corpus (a file on disk). */
export function isCorpusPdfSourceKind(kind: string | null | undefined): boolean {
  return requireKind(kind) === "statement_pdf";
}

/** The Santander statement JSON. */
export function isJsonStatementSourceKind(kind: string | null | undefined): boolean {
  return requireKind(kind) === "statement_json";
}
