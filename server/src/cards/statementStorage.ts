/**
 * How a canonical card statement is stored (`cc_statements`, `cc_statement_lines`), and its import
 * fingerprint. A leaf (no database): the import writes these columns, and migration 292 re-derives
 * every stored statement's fingerprint from the same columns read back.
 *
 * **The fingerprint** (`import_fingerprint`) lets the incremental import skip a statement whose
 * content is what was imported last time: a hash of the statement's stored columns and of each of
 * its lines' stored columns — what the ledger keeps of the document, not the bytes a source
 * printed, so two renderings of the same statement (a number written «13,77» or «13.77», a
 * re-downloaded PDF under another file name) hash alike. The statement's identity columns (its
 * document name and close: the row the import resolves it to) and the columns the import derives
 * (the line kind, the origin-currency label, the dedupe keys, ids) stay out, and so do the lines
 * the import drops as repeats within the statement. A statement whose import skipped a line as a
 * duplicate of a line on ANOTHER statement hashes differently from its stored lines; the import
 * writes the incoming statement's hash, so only the migration's re-derivation can disagree, and
 * such a statement re-imports once.
 */
import crypto from "node:crypto";
import {
  fingerprintCardLineDate,
  parseDdMmYyToIso,
  STORED_CARD_LINE_DATE_PATTERN,
  storedCardLineDate,
  type CardCanonicalLine,
  type CardCanonicalStatement,
} from "nw-tracker-contracts";
import { ccCardGroupOrDefault } from "../ccIssuers.js";
import { canonicalCcLineDedupeKeys } from "../ccDedupeKey.js";

// Kept: the peso and dollar slots below are stored formats (the fingerprint hashes their keys and
// order); renaming them would re-fingerprint, and re-import, every stored statement.
/**
 * A line's amount in the legacy two-slot view (the generated columns migration 319 derived from
 * `amount` + `currency` and 324 dropped): a peso line's pesos with dollars NULL, a dollar line 0 pesos
 * and its dollars. A line in any other currency has neither; its peso slot is `otherCurrencyPesoSlot`,
 * which each stored format fixes: 0 in the import fingerprint (`storedLineColumnsForFingerprint`, which
 * adds the line's own currency and amount beside it), NULL in the feed mirror's report rows
 * (`removed_by_mirror`, an ingest contract field). Money readers read `amount` + `currency`.
 */
export function legacyAmountSlots<A extends number | null, P extends 0 | null>(
  line: { amount: A; currency: string },
  otherCurrencyPesoSlot: P
): { amount_clp: A | 0 | P; amount_usd: A | null } {
  switch (legacyAmountColumn(line.currency)) {
    case "amount_clp":
      return { amount_clp: line.amount, amount_usd: null };
    case "amount_usd":
      return { amount_clp: 0, amount_usd: line.amount };
    default:
      return { amount_clp: otherCurrencyPesoSlot, amount_usd: null };
  }
}

/**
 * The legacy two-slot column a line's amount reads in (`amount_clp` for pesos, `amount_usd` for
 * dollars; generated from `amount` + `currency` since migration 319), or null for a line in any
 * other currency, which those columns do not carry.
 */
export function legacyAmountColumn(currency: string): "amount_clp" | "amount_usd" | null {
  switch (currency) {
    case "clp":
      return "amount_clp";
    case "usd":
      return "amount_usd";
    default:
      return null;
  }
}

/** The ledger's `cc_statements` columns of a canonical statement (header totals as stored). */
export function storedStatementColumns(statement: CardCanonicalStatement) {
  const h = statement.header;
  return {
    card_group: ccCardGroupOrDefault(statement.card_group),
    source_pdf: statement.document.trim(),
    statement_date: statement.close.trim(),
    period_from: statement.period_from,
    period_to: statement.period_to,
    pay_by: statement.pay_by,
    card_last4: statement.card_last4,
    card_product: statement.card_product,
    layout: statement.layout,
    currency: statement.currency,
    // An empty header cell (a total the statement does not print) stores 0, monto_facturado null
    // (as printed, whatever the sign: a period that ended in credit bills a negative amount, one
    // with nothing to pay 0 — `statementHeaderFacturado`).
    saldo_anterior: h.saldo_anterior ?? 0,
    abono: h.abono ?? 0,
    compras_cargos: h.compras_cargos ?? 0,
    deuda_total: h.deuda_total ?? 0,
    monto_facturado: h.monto_facturado,
    monto_pagado_anterior: h.monto_pagado_anterior ?? 0,
    monto_pagado_anterior_date: h.monto_pagado_anterior_date,
    // The printed following cycle (`ccBillingCloses.ts`), DD/MM/YYYY like period_from/to.
    next_period_from: h.next_period_from,
    next_period_to: h.next_period_to,
  };
}

/**
 * The ledger's `cc_statement_lines` columns of a canonical line (dedupe key and ids apart). Every
 * line writer goes through it, so it holds the one-currency rule: a line is in its statement's
 * currency, for every statement kind (an open bucket is one card currency's,
 * `openWebPasteSourcePdf`); anything else throws before a row is written.
 */
export function storedLineColumns(statement: CardCanonicalStatement, line: CardCanonicalLine) {
  if (line.currency !== statement.currency) {
    throw new Error(
      `card line in ${line.currency} on the ${statement.currency} statement ${statement.document} (${statement.close}): ` +
        `a line is in its statement's currency`
    );
  }
  const inst = line.installment;
  // The fingerprint's two-slot amounts are its hash format only: a stored row is `amount` + `currency`.
  const {
    amount_clp: _fingerprintClp,
    amount_usd: _fingerprintUsd,
    valor_cuota_mensual_clp: _fingerprintCuota,
    other_currency_amount: _fingerprintOther,
    ...columns
  } = storedLineColumnsForFingerprint(statement, line) as ReturnType<typeof storedLineColumnsForFingerprint> & { other_currency_amount?: string };
  return {
    ...columns,
    // The ledger's one day shape (`storedCardLineDate`); the fingerprint hashes the printed text.
    transaction_date: storedCardLineDate(line.printed_transaction_date, line.transaction_date),
    posting_date: storedCardLineDate(line.printed_posting_date, line.posting_date),
    amount: line.amount,
    currency: line.currency,
    // A one-shot peso line stores a 0 cuota, any other currency none (the legacy slots read 0 / NULL).
    cuota_amount: inst?.cuota_amount ?? (legacyAmountColumn(line.currency) === "amount_clp" ? 0 : null),
  };
}

/**
 * The write funnel's check on a line's days (`importCcStatementsMerge`): each is null or the ledger's
 * one shape, padded `dd/mm/yyyy` of a real day — the shape the flow trigger reads. Anything else
 * throws before the row is written.
 */
export function assertStoredCardLineDates(row: { transaction_date: string | null; posting_date: string | null }, where: string): void {
  for (const [column, value] of [
    ["transaction_date", row.transaction_date],
    ["posting_date", row.posting_date],
  ] as const) {
    if (value == null) continue;
    if (!STORED_CARD_LINE_DATE_PATTERN.test(value) || parseDdMmYyToIso(value) == null) {
      throw new Error(`${where}: card line ${column} «${value}» is not a padded dd/mm/yyyy day`);
    }
  }
}

/**
 * The line's columns as the fingerprint hashes them: the days as the document printed them
 * (`fingerprintCardLineDate`: the stored shape before migration 370) and the legacy two-slot
 * amounts (unchanged since migration 292), so a statement imported before 370 or 319 keeps its hash,
 * plus — only for a line in another currency than pesos or dollars — its currency and amount.
 */
function storedLineColumnsForFingerprint(statement: CardCanonicalStatement, line: CardCanonicalLine) {
  const inst = line.installment;
  const { amount_clp, amount_usd } = legacyAmountSlots(line, 0);
  return {
    transaction_date: fingerprintCardLineDate(line.printed_transaction_date, line.transaction_date),
    posting_date: fingerprintCardLineDate(line.printed_posting_date, line.posting_date),
    place: line.place,
    merchant: line.merchant || null,
    description_merged: line.description,
    country: line.country,
    amount_orig: line.origin_amount,
    amount_clp,
    amount_usd,
    installment_flag: inst ? 1 : 0,
    nro_cuota_current: inst?.number ?? 0,
    nro_cuota_total: inst?.count ?? 0,
    valor_cuota_mensual_clp: inst?.cuota_amount ?? 0,
    interest_rate_text: inst?.interest_rate_text ?? null,
    tipo_cuota: inst?.cuota_type ?? null,
    parser_row_id: line.document.line_id,
    raw_line: line.document.raw_text,
    origin_card_last4: line.origin_card_last4 ?? statement.card_last4,
    ...(legacyAmountColumn(line.currency) != null ? {} : { other_currency_amount: `${line.currency}:${line.amount}` }),
  };
}

/** The line's import dedupe keys (the document's, plus the one-shot key). */
export function canonicalLineDedupeKeys(cardGroup: string, line: CardCanonicalLine): string[] {
  return canonicalCcLineDedupeKeys(cardGroup, {
    installment: line.installment != null,
    dateIso: line.transaction_date ?? line.posting_date,
    merchant: line.merchant,
    // A line in another currency than pesos or dollars keys on its own amount (the peso slot is 0).
    amountClp: legacyAmountColumn(line.currency) != null ? legacyAmountSlots(line, 0).amount_clp : line.amount,
    documentKey: line.document.dedupe_key,
  });
}

/**
 * The statement's lines less those the import drops as repeats of an earlier line of the same
 * statement (every one of its dedupe keys already taken: the parser printed the same line twice).
 * A colliding computed key with a fresh document key is a same-statement twin and stays — the
 * import suffixes it `#dupN`, and the suffixed key is what later lines collide with.
 */
export function statementLinesLessRepeats(statement: CardCanonicalStatement): CardCanonicalLine[] {
  const cardGroup = ccCardGroupOrDefault(statement.card_group);
  const seen = new Set<string>();
  const kept: CardCanonicalLine[] = [];
  for (const line of statement.lines) {
    const keys = canonicalLineDedupeKeys(cardGroup, line);
    if (keys.length > 0 && keys.every((k) => seen.has(k))) continue;
    for (const k of keys) {
      let key = k;
      if (seen.has(key)) {
        let n = 1;
        while (seen.has(`${k}#dup${n}`)) n += 1;
        key = `${k}#dup${n}`;
      }
      seen.add(key);
    }
    kept.push(line);
  }
  return kept;
}

/** The stored columns the fingerprint hashes, per statement and per line (see the module comment). */
export type StoredStatementForFingerprint = Omit<ReturnType<typeof storedStatementColumns>, "source_pdf" | "statement_date">;
export type StoredLineForFingerprint = ReturnType<typeof storedLineColumnsForFingerprint>;

const STATEMENT_FINGERPRINT_COLUMNS = [
  "card_group",
  "period_from",
  "period_to",
  "pay_by",
  "card_last4",
  "card_product",
  "layout",
  "currency",
  "saldo_anterior",
  "abono",
  "compras_cargos",
  "deuda_total",
  "monto_facturado",
  "monto_pagado_anterior",
  "monto_pagado_anterior_date",
  "next_period_from",
  "next_period_to",
] as const satisfies readonly (keyof StoredStatementForFingerprint)[];

const LINE_FINGERPRINT_COLUMNS = [
  "transaction_date",
  "posting_date",
  "place",
  "merchant",
  "description_merged",
  "country",
  "amount_orig",
  "amount_clp",
  "amount_usd",
  "installment_flag",
  "nro_cuota_current",
  "nro_cuota_total",
  "valor_cuota_mensual_clp",
  "interest_rate_text",
  "tipo_cuota",
  "parser_row_id",
  "raw_line",
  "origin_card_last4",
] as const satisfies readonly (keyof StoredLineForFingerprint)[];

const canonicalValue = (v: unknown): string | number | null => (v == null ? null : typeof v === "number" ? v : String(v));

/** The fingerprint of a statement given as its stored columns (the import's and migration 292's). */
export function storedStatementFingerprint(
  statement: Record<(typeof STATEMENT_FINGERPRINT_COLUMNS)[number], unknown>,
  lines: readonly Record<(typeof LINE_FINGERPRINT_COLUMNS)[number], unknown>[]
): string {
  const head = JSON.stringify(STATEMENT_FINGERPRINT_COLUMNS.map((c) => canonicalValue(statement[c])));
  const body = lines
    .map((line) => {
      const values = LINE_FINGERPRINT_COLUMNS.map((c) => canonicalValue(line[c]));
      const other = (line as { other_currency_amount?: unknown }).other_currency_amount;
      if (other != null) values.push(String(other));
      return JSON.stringify(values);
    })
    .sort();
  const h = crypto.createHash("sha256");
  h.update(head).update("\n");
  for (const line of body) h.update(line).update("\n");
  return h.digest("hex").slice(0, 32);
}

/** A stored `cc_statement_lines` row as the fingerprint reads it (the stored columns it hashes). */
export type StoredLineRowForFingerprint = Omit<StoredLineForFingerprint, "amount_clp" | "amount_usd" | "valor_cuota_mensual_clp" | "other_currency_amount"> & {
  amount: number;
  currency: string;
  cuota_amount: number | null;
};

/**
 * The fingerprint of a statement from its stored rows, for a writer that changed a stored statement's
 * lines outside the import (a script): each row read back into the import's hash input
 * (`storedLineColumnsForFingerprint`) — the two slots with a third currency's peso slot 0 and its own
 * currency and amount beside, the cuota as the line stores it (0 when it stores none). The days are
 * hashed as stored; the import hashes them as printed (`fingerprintCardLineDate`), so a statement
 * whose stored days differ from its printed ones re-imports once.
 */
export function storedStatementFingerprintOfRows(
  statement: Record<(typeof STATEMENT_FINGERPRINT_COLUMNS)[number], unknown>,
  rows: readonly StoredLineRowForFingerprint[]
): string {
  return storedStatementFingerprint(
    statement,
    rows.map(({ amount, currency, cuota_amount, ...rest }) => ({
      ...rest,
      ...legacyAmountSlots({ amount, currency }, 0),
      valor_cuota_mensual_clp: cuota_amount ?? 0,
      ...(legacyAmountColumn(currency) != null ? {} : { other_currency_amount: `${currency}:${amount}` }),
    }))
  );
}

/**
 * A canonical statement's fingerprint: its lines as the import would store them, less the repeats
 * it drops ({@link statementLinesLessRepeats}).
 */
export function cardStatementFingerprint(statement: CardCanonicalStatement): string {
  return storedStatementFingerprint(
    storedStatementColumns(statement),
    statementLinesLessRepeats(statement).map((line) => storedLineColumnsForFingerprint(statement, line))
  );
}

/**
 * The import's rule (`importCcStatementsMerge`): a line's dedupe keys against the keys earlier lines of its statement took (`seen`, updated): every
 * key already taken is a truly redundant repeat (`"repeat"`); otherwise each colliding key gets the
 * occurrence suffix `#dupN` (a same-statement twin: identical merchant, amount and day twice) and
 * the keys as stored are returned (the last one is the line's `dedupe_key`). A line with no keys
 * returns none.
 */
export function takeBatchDedupeKeys(seen: Set<string>, keys: readonly string[]): string[] | "repeat" {
  if (keys.length === 0) return [];
  if (keys.every((k) => seen.has(k))) return "repeat";
  const out = keys.map((k) => {
    if (!seen.has(k)) return k;
    let n = 1;
    while (seen.has(`${k}#dup${n}`)) n += 1;
    return `${k}#dup${n}`;
  });
  for (const k of out) seen.add(k);
  return out;
}
