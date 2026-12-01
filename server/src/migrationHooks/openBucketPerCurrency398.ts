import type { Database as DatabaseType } from "better-sqlite3";

/**
 * Migration 398 hook (docs/card-statement-streams-plan.md S1): one open bucket per card currency and
 * billing month. A card kept ONE open bucket per month (`import:web-paste|open|<YYYY-MM>`, in the
 * card's primary statement currency) holding the open cycle's lines of every currency; now a line
 * lives in the bucket of its own currency, `import:web-paste|open|<YYYY-MM>|<currency>`. The name's
 * format is frozen here as it stood at 398 (`bucketName398` / `parseBucket398`), never read from the
 * live builder (`cards/openWebPasteSource.ts`), so a later change of that format cannot change what
 * this migration does on a database still below 398.
 *
 * 1. Every open bucket's `source_pdf` is renamed to carry its own currency (the generated
 *    `source_kind` still reads `listing_open` off the prefix, migration 274).
 * 2. Each line on an open bucket whose currency differs from the bucket's moves to its sibling of
 *    the line's currency: same account, card group, statement date, card last4 and layout, header
 *    totals null — found, else inserted. The move is `UPDATE cc_statement_lines SET statement_id`:
 *    the line keeps its id, flow (category «Único», note, big group, arrival stamp — all keyed on
 *    the flow), evidence row, per-line category override and every link (planted payment, traspaso,
 *    prepayment, annulment: they reference the line id), its stored kind and keys.
 * 3. Throws, rolling the migration back, when any line of any statement is left in another
 *    currency than its statement's, when the number of lines changed, or when a moved line's id,
 *    flow, dedupe key, parser row id, kind, currency or amount changed.
 *
 * Triggers that fire: `mark_input_cc_statements_au` on the rename (source_pdf is watched: an
 * old/new `mark_input_changes` pair per bucket), `mark_input_cc_statements_ai` per sibling inserted,
 * `mark_input_cc_statement_lines_au` per moved line (statement_id is watched: an old/new pair).
 * None writes a row of the card ledger: the `write_log_*_au` triggers skip a change of a watched
 * column, the kind trigger (`cc_statement_lines_kind_au`) fires only on installment_flag, merchant,
 * amount or currency, and the flow triggers fire on line insert and delete only.
 *
 * Idempotent: a renamed bucket parses as one, and a store with no mixed bucket moves nothing (a
 * fresh database has no buckets). Pure (no `db` import, no live code): takes the handle.
 */
const BUCKET_PREFIX_398 = "import:web-paste|open|";
const BUCKET_RE_398 = /^import:web-paste\|open\|(\d{4}-\d{2})\|([a-z]{3,})$/;

function bucketName398(billingMonth: string, currency: string): string {
  if (!/^\d{4}-\d{2}$/.test(billingMonth)) throw new Error(`open bucket: billing month «${billingMonth}» is not YYYY-MM`);
  if (!/^[a-z]{3,}$/.test(currency)) throw new Error(`open bucket: currency «${currency}» is not a lowercase code`);
  return `${BUCKET_PREFIX_398}${billingMonth}|${currency}`;
}

function parseBucket398(sourcePdf: string): { month: string; currency: string } | null {
  const t = sourcePdf.trim();
  if (!t.startsWith(BUCKET_PREFIX_398)) return null;
  const m = BUCKET_RE_398.exec(t);
  if (!m) throw new Error(`open bucket «${t}» does not name its month and currency (import:web-paste|open|<YYYY-MM>|<currency>)`);
  return { month: m[1]!, currency: m[2]! };
}

export function runOpenBucketPerCurrency398(dbi: DatabaseType): { renamed: number; siblings: number; moved: number } {
  type LineRow = {
    id: number;
    statement_id: number;
    flow_id: number | null;
    dedupe_key: string | null;
    parser_row_id: string | null;
    kind: string | null;
    currency: string;
    amount: number | null;
  };
  const bucketLines = (): LineRow[] =>
    dbi
      .prepare(
        `SELECT l.id, l.statement_id, l.flow_id, l.dedupe_key, l.parser_row_id, l.kind, l.currency, l.amount
         FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.source_kind = 'listing_open' ORDER BY l.id`
      )
      .all() as LineRow[];
  const lineCount = (): number => (dbi.prepare(`SELECT COUNT(*) AS n FROM cc_statement_lines`).get() as { n: number }).n;
  const before = bucketLines();
  const linesBefore = lineCount();

  // 1. Rename: the one-per-month bucket names its currency.
  type Bucket = {
    id: number;
    account_id: number;
    card_group: string;
    source_pdf: string;
    statement_date: string;
    period_from: string | null;
    period_to: string | null;
    pay_by: string | null;
    card_last4: string | null;
    card_product: string | null;
    layout: string;
    currency: string;
  };
  const selBuckets = dbi.prepare(
    `SELECT id, account_id, card_group, source_pdf, statement_date, period_from, period_to, pay_by, card_last4, card_product, layout, currency
     FROM cc_statements WHERE source_kind = 'listing_open' ORDER BY id`
  );
  const rename = dbi.prepare(`UPDATE cc_statements SET source_pdf = ? WHERE id = ?`);
  let renamed = 0;
  for (const b of selBuckets.all() as Bucket[]) {
    const old = /^import:web-paste\|open\|(\d{4}-\d{2})$/.exec(b.source_pdf.trim());
    if (old) {
      rename.run(bucketName398(old[1]!, b.currency), b.id);
      renamed += 1;
      continue;
    }
    const parsed = parseBucket398(b.source_pdf);
    if (!parsed || parsed.currency !== b.currency) {
      throw new Error(`migration 398: open bucket ${b.id} «${b.source_pdf}» is neither the old nor the new name of a ${b.currency} bucket`);
    }
  }

  // 2. Move each line in another currency than its bucket's to the bucket of its own currency.
  const buckets = new Map((selBuckets.all() as Bucket[]).map((b) => [b.id, b]));
  const findSibling = dbi.prepare(
    `SELECT id, currency FROM cc_statements WHERE account_id = ? AND card_group = ? AND source_pdf = ? AND statement_date = ?`
  );
  const insSibling = dbi.prepare(
    `INSERT INTO cc_statements (
       account_id, card_group, source_pdf, statement_date, period_from, period_to, pay_by,
       card_last4, card_product, layout, currency,
       saldo_anterior, abono, compras_cargos, deuda_total, monto_facturado
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`
  );
  const moveLine = dbi.prepare(`UPDATE cc_statement_lines SET statement_id = ? WHERE id = ?`);
  let siblings = 0;
  let moved = 0;
  for (const line of before) {
    const b = buckets.get(line.statement_id)!;
    if (line.currency === b.currency) continue;
    const month = parseBucket398(b.source_pdf)!.month;
    const name = bucketName398(month, line.currency);
    const found = findSibling.get(b.account_id, b.card_group, name, b.statement_date) as { id: number; currency: string } | undefined;
    let to: number;
    if (found) {
      if (found.currency !== line.currency) throw new Error(`migration 398: bucket ${found.id} «${name}» is in ${found.currency}`);
      to = found.id;
    } else {
      to = Number(
        insSibling.run(
          b.account_id, b.card_group, name, b.statement_date, b.period_from, b.period_to, b.pay_by,
          b.card_last4, b.card_product, b.layout, line.currency
        ).lastInsertRowid
      );
      siblings += 1;
    }
    moveLine.run(to, line.id);
    moved += 1;
  }

  // 3. Checks: no line in another currency than its statement's; every line kept as it was.
  const mixed = dbi
    .prepare(
      `SELECT COUNT(*) AS n FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.currency <> s.currency`
    )
    .get() as { n: number };
  if (mixed.n > 0) throw new Error(`migration 398: ${mixed.n} card line(s) left in another currency than their statement's`);
  if (lineCount() !== linesBefore) throw new Error(`migration 398: card line count changed (${linesBefore} → ${lineCount()})`);
  const after = new Map(bucketLines().map((l) => [l.id, l]));
  for (const l of before) {
    const a = after.get(l.id);
    const same =
      a != null &&
      a.flow_id === l.flow_id &&
      a.dedupe_key === l.dedupe_key &&
      a.parser_row_id === l.parser_row_id &&
      a.kind === l.kind &&
      a.currency === l.currency &&
      a.amount === l.amount;
    if (!same) throw new Error(`migration 398: open-bucket line ${l.id} changed or left the open buckets`);
  }
  if (after.size !== before.length) throw new Error(`migration 398: ${after.size - before.length} line(s) joined the open buckets`);
  if (renamed > 0 || moved > 0) {
    console.log(`[migration 398] open buckets: ${renamed} renamed with their currency, ${siblings} sibling bucket(s) created, ${moved} line(s) moved`);
  }
  return { renamed, siblings, moved };
}
