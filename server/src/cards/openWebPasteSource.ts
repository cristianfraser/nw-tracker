/**
 * The source name of a card's open bucket: one per billing month and card currency,
 * `import:web-paste|open|<YYYY-MM>|<currency>` (docs/history/card-statement-streams-plan.md D; migration
 * 400 renamed the one-per-month buckets). Built and read only here (a leaf, no database:
 * `ccOpenWebPasteRepair.ts` re-exports it; migration 400's hook keeps its own frozen copy). The stored kind
 * (`cc_statements.source_kind`, migration 274) reads `listing_open` off the prefix.
 */
export const OPEN_WEB_PASTE_SOURCE_PREFIX = "import:web-paste|open|";

const BUCKET_RE = /^import:web-paste\|open\|(\d{4}-\d{2})\|([a-z]{3,})$/;

/** The open bucket of `billingMonth` holding the card's lines in `currency`. */
export function openWebPasteSourcePdf(billingMonth: string, currency: string): string {
  if (!/^\d{4}-\d{2}$/.test(billingMonth)) throw new Error(`open bucket: billing month «${billingMonth}» is not YYYY-MM`);
  if (!/^[a-z]{3,}$/.test(currency)) throw new Error(`open bucket: currency «${currency}» is not a lowercase code`);
  return `${OPEN_WEB_PASTE_SOURCE_PREFIX}${billingMonth}|${currency}`;
}

/** Whether a source id names an open bucket (its prefix; the stored kind `listing_open`). */
export function isOpenWebPasteSource(sourcePdf: string | null | undefined): boolean {
  return String(sourcePdf ?? "").trim().startsWith(OPEN_WEB_PASTE_SOURCE_PREFIX);
}

/**
 * An open bucket's month and currency; null for any other source. A source with the bucket prefix
 * that does not name both (the one-per-month form migration 400 renamed) throws.
 */
export function parseOpenWebPasteBucket(sourcePdf: string | null | undefined): { month: string; currency: string } | null {
  const t = String(sourcePdf ?? "").trim();
  if (!t.startsWith(OPEN_WEB_PASTE_SOURCE_PREFIX)) return null;
  const m = BUCKET_RE.exec(t);
  if (!m) throw new Error(`open bucket «${t}» does not name its month and currency (import:web-paste|open|<YYYY-MM>|<currency>)`);
  return { month: m[1]!, currency: m[2]! };
}

/** An open bucket's billing month (readers keyed on the month); null for any other source. */
export function parseOpenWebPasteBillingMonth(sourcePdf: string | null | undefined): string | null {
  return parseOpenWebPasteBucket(sourcePdf)?.month ?? null;
}
