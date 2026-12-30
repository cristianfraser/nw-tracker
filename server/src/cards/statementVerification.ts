/**
 * How each card statement on file was verified, as structured state (`cc_statement_verifications`):
 * by a printed total its lines reproduce, by the close the card feed saw, or by its successor's
 * printed opening balance (`statementChain.ts`). A statement no check verified has a row too, with
 * the reason, so it stays visible.
 *
 * The import gate records each statement it reads ({@link recordStatementVerifications}); the settle
 * pass ({@link settleStatementChains}) then holds every statement that prints no total to its
 * successor on file, in either import order: it runs after every statement import of the card, so a
 * successor that arrives later verifies the statement waiting for it, and a successor that is
 * replaced or removed sends it back to be judged again.
 *
 * What a person completed counts: a statement its reading left unverified is judged again by its lines on file
 * ({@link recordLinesOnFile}, and the chain). That only ever verifies. What an import refuses or keeps verified is the
 * reading's, whose sum (`lines_minor`) leaves nothing out: the file lacks a line another statement holds already.
 *
 * A close the card feed states after the statement was imported verifies it then
 * ({@link verifyStatementsByFeedClose}), as the gate would have with the close on file.
 *
 * A chain that does not close refuses the import that wrote either statement, as a printed total
 * that does not reproduce does. Between two statements already on file as they were, nothing is
 * being written to refuse: the statement is recorded as unverified, naming both figures.
 */
import { parseDdMmYyToIso } from "nw-tracker-contracts/formats/dates";
import { statementLayoutFamily, type CardCanonicalStatement, type CardStatementStandingUnverified } from "nw-tracker-contracts";
import type { StatementUnverifiedKind } from "nw-tracker-contracts/dto/creditCard";
import { db } from "../db.js";
import { fromMinorIn, toMinorIn } from "../displayUnits.js";
import { minorAmountSql } from "../moneySql.js";
import { billedByLinesOnFileMinor, CcStatementImportReconcileError, NO_PRINTED_TOTAL_REASON, type CcImportReconcileEntry, type CcImportReconcileResult } from "../ccStatementImportReconcile.js";
import { feedCrossCheckComparesStatement } from "../ccBillingCloses.js";
import { endUnverifiedNoticesOf, hasStandingAcceptance, isAccepted, unverifiedStatementsOf } from "./statementAcceptance.js";
import { chainVerdict } from "./statementChain.js";
import { billingMonthForCcStatement } from "./statementMonth.js";

export type StatementVerifiedBy = "printed_total" | "feed_close" | "successor_opening";

/**
 * Stores what the gate read of each statement: the check that verified it or why none did, and the
 * operands of the successor check. A statement the gate refused is recorded only by the backfill of
 * statements already on file (`figures_not_reproduced`): an import never gets this far with one.
 */
export function recordStatementVerifications(entries: readonly CcImportReconcileEntry[], statementIdOf: (statement: CardCanonicalStatement) => number): number[] {
  const upsert = db.prepare(
    `INSERT INTO cc_statement_verifications (statement_id, verified_by, unverified_kind, unverified_reason, opening_minor, lines_minor, successor_statement_id, updated_at)
     VALUES (@statement_id, @verified_by, @unverified_kind, @unverified_reason, @opening_minor, @lines_minor, NULL, datetime('now'))
     ON CONFLICT(statement_id) DO UPDATE SET verified_by = excluded.verified_by, unverified_kind = excluded.unverified_kind,
       unverified_reason = excluded.unverified_reason, opening_minor = excluded.opening_minor, lines_minor = excluded.lines_minor,
       successor_statement_id = NULL, updated_at = excluded.updated_at`
  );
  const ids: number[] = [];
  for (const { result, statement } of entries) {
    const failed = !result.ok && !result.skipped;
    const kind: StatementUnverifiedKind | null =
      result.verified_by != null ? null : failed ? "figures_not_reproduced" : result.skipped ? "no_printed_total" : "scan_misses_figure";
    const opening = statement.header.saldo_anterior;
    const statementId = statementIdOf(statement);
    upsert.run({
      statement_id: statementId,
      verified_by: result.verified_by,
      unverified_kind: kind,
      unverified_reason: kind == null ? null : failed ? "its lines do not add up to the figures it prints" : (result.unverified_reason ?? NO_PRINTED_TOTAL_REASON),
      opening_minor: opening == null ? null : toMinorIn(opening, statement.currency),
      lines_minor: toMinorIn(result.lines_billed, statement.currency),
    });
    ids.push(statementId);
  }
  return ids;
}

/**
 * Whether a reading contradicts itself: an international document that states its debt, read as zero, beside an opening
 * balance its lines do not bring to zero. The reader missed that figure or some lines. A debt it did not find at all says nothing.
 */
const readingContradictsItself = ({ header, layout }: CardCanonicalStatement, linesBilled: number, currency: string): boolean =>
  statementLayoutFamily(layout) === "international" &&
  header.deuda_total === 0 &&
  header.saldo_anterior != null &&
  header.saldo_anterior !== 0 &&
  toMinorIn(header.saldo_anterior, currency) + toMinorIn(linesBilled, currency) !== 0;

/** Marks the readings that found no printed total and are known to have left something out (`reading_incomplete`). */
export function noteIncompleteReading(statementId: number, { statement, result }: CcImportReconcileEntry): void {
  const incomplete = result.verified_by == null && result.skipped && readingContradictsItself(statement, result.lines_billed, statement.currency) ? 1 : 0;
  db.prepare(`UPDATE cc_statement_verifications SET reading_incomplete = @incomplete WHERE statement_id = @id AND reading_incomplete <> @incomplete`).run({ id: statementId, incomplete });
}

/**
 * Records what the check of a statement's lines on file found, for one its reading left unverified: the figure they
 * reproduce now, or, on a scan whose lines were changed, how far they still are. The reading's own operands stay, and an
 * accepted statement keeps its reason, which its acceptance is bound to.
 */
export function recordLinesOnFile(statementId: number, result: CcImportReconcileResult): void {
  if (result.verified_by != null) {
    db.prepare(
      `UPDATE cc_statement_verifications SET verified_by = ?, unverified_kind = NULL, unverified_reason = NULL, successor_statement_id = NULL,
         updated_at = datetime('now') WHERE statement_id = ? AND verified_by IS NULL`
    ).run(result.verified_by, statementId);
    return;
  }
  if (result.unverified_reason == null || hasStandingAcceptance(statementId)) return;
  db.prepare(
    `UPDATE cc_statement_verifications SET unverified_reason = @reason, updated_at = datetime('now')
     WHERE statement_id = @id AND unverified_kind = 'scan_misses_figure' AND unverified_reason <> @reason`
  ).run({ id: statementId, reason: result.unverified_reason });
}

type ChainRow = {
  statement_id: number;
  verified_by: StatementVerifiedBy | null;
  unverified_kind: StatementUnverifiedKind | null;
  unverified_reason: string | null;
  opening_minor: number | null;
  lines_minor: number;
  successor_statement_id: number | null;
  card_group: string;
  source_pdf: string;
  source_kind: string;
  layout: string;
  currency: string;
  statement_date: string;
  period_from: string | null;
  period_to: string | null;
  next_period_from: string | null;
};

function chainRows(accountId: number): ChainRow[] {
  return db
    .prepare(
      `SELECT v.statement_id, v.verified_by, v.unverified_kind, v.unverified_reason, v.opening_minor, v.lines_minor, v.successor_statement_id,
              s.card_group, s.source_pdf, s.source_kind, s.layout, s.currency, s.statement_date, s.period_from, s.period_to, s.next_period_from
       FROM cc_statement_verifications v JOIN cc_statements s ON s.id = v.statement_id
       WHERE s.account_id = ?
       ORDER BY v.statement_id`
    )
    .all(accountId) as ChainRow[];
}

function requiredIso(raw: string, what: string): string {
  const iso = parseDdMmYyToIso(raw);
  if (!iso) throw new Error(`card statement verification: ${what} «${raw}» is not a date`);
  return iso;
}

const optionalIso = (raw: string | null): string | null => (raw == null || raw.trim() === "" ? null : parseDdMmYyToIso(raw));

function billingMonthOf(row: ChainRow): string {
  return billingMonthForCcStatement({ statement_date: row.statement_date, period_to: row.period_to }) ?? row.statement_date;
}

const money = (minor: number, currency: string): string => `${fromMinorIn(minor, currency)} ${currency.toUpperCase()}`;

/**
 * Judges every statement of the card that waits for the successor check (it prints no total, or a
 * successor verified it before) against the successor on file. `writtenStatementIds` are the
 * statements this import wrote: a chain that does not close on one of them throws the import's
 * refusal, so nothing of it is kept.
 */
export function settleStatementChains(accountId: number, writtenStatementIds: ReadonlySet<number>): void {
  const rows = chainRows(accountId);
  const update = db.prepare(
    `UPDATE cc_statement_verifications
     SET verified_by = @verified_by, unverified_kind = @unverified_kind, unverified_reason = @unverified_reason,
         successor_statement_id = @successor_statement_id, updated_at = datetime('now')
     WHERE statement_id = @statement_id
       AND (verified_by IS NOT @verified_by OR unverified_kind IS NOT @unverified_kind OR unverified_reason IS NOT @unverified_reason
            OR successor_statement_id IS NOT @successor_statement_id)`
  );
  for (const s of rows) {
    const waits = s.verified_by === "successor_opening" || (s.verified_by == null && (s.unverified_kind === "no_printed_total" || s.unverified_kind === "successor_differs"));
    if (!waits) continue;
    const statement = {
      family: statementLayoutFamily(s.layout),
      period_to: optionalIso(s.period_to),
      close: requiredIso(s.statement_date, `statement ${s.statement_id}'s close`),
      next_period_from: optionalIso(s.next_period_from),
      opening_minor: s.opening_minor,
    };
    // The lines of a statement being written are not on file yet.
    let onFile: number | null = null;
    const billed = () => (writtenStatementIds.has(s.statement_id) ? s.lines_minor : (onFile ??= billedByLinesOnFileMinor({ ...s, id: s.statement_id })));
    let closes: ChainRow | null = null;
    let breaks: ChainRow | null = null;
    for (const t of rows) {
      if (t.statement_id === s.statement_id || t.currency !== s.currency || t.card_group !== s.card_group || t.source_pdf === s.source_pdf) continue;
      const successor = { period_from: optionalIso(t.period_from), opening_minor: t.opening_minor };
      let verdict = chainVerdict({ ...statement, lines_minor: s.lines_minor }, successor);
      if (verdict === "breaks") verdict = chainVerdict({ ...statement, lines_minor: billed() }, successor);
      if (verdict === "closes") closes ??= t;
      else if (verdict === "breaks") breaks ??= t;
    }
    if (breaks != null && s.opening_minor != null && breaks.opening_minor != null) {
      const lines = billed();
      const expected = s.opening_minor + lines;
      const reason =
        `its opening balance ${money(s.opening_minor, s.currency)} plus its lines ${money(lines, s.currency)} is ${money(expected, s.currency)}, ` +
        `and the next statement (${breaks.source_pdf}) opens with ${money(breaks.opening_minor, s.currency)}`;
      if (writtenStatementIds.has(s.statement_id) || writtenStatementIds.has(breaks.statement_id)) {
        const message =
          `CC import reconcile failed for ${billingMonthOf(s)} (${s.source_pdf}, ${s.currency.toUpperCase()}): ${NO_PRINTED_TOTAL_REASON}, and ${reason}; ` +
          "nothing was written for this card.";
        console.error(`[cc-import-reconcile] ${message}`);
        const detail: CcImportReconcileResult = {
          billing_month: billingMonthOf(s),
          source_pdf: s.source_pdf,
          currency: s.currency,
          ok: false,
          skipped: false,
          skip_reason: null,
          checks: [
            {
              code: "successor_opening",
              ok: false,
              enforced: true,
              reads_lines: true,
              expected: fromMinorIn(breaks.opening_minor, s.currency),
              actual: fromMinorIn(expected, s.currency),
              delta: fromMinorIn(expected - breaks.opening_minor, s.currency),
              detail: "opening balance + lines vs the next statement's printed opening balance",
            },
          ],
          parsed_sums: { parsed_operaciones: 0, parsed_operaciones_credits: 0, parsed_cargos_abonos: 0, parsed_cuotas: 0, parsed_mid_period_payments: 0, parsed_traspaso_nacional: 0 },
          row_count: 0,
          unverified_reason: null,
          verified_by: null,
          lines_billed: fromMinorIn(lines, s.currency),
        };
        throw new CcStatementImportReconcileError(message, detail);
      }
      update.run({ statement_id: s.statement_id, verified_by: null, unverified_kind: "successor_differs", unverified_reason: reason, successor_statement_id: breaks.statement_id });
      continue;
    }
    if (closes != null) {
      update.run({ statement_id: s.statement_id, verified_by: "successor_opening", unverified_kind: null, unverified_reason: null, successor_statement_id: closes.statement_id });
      continue;
    }
    update.run({ statement_id: s.statement_id, verified_by: null, unverified_kind: "no_printed_total", unverified_reason: NO_PRINTED_TOTAL_REASON, successor_statement_id: null });
  }
}

/**
 * The statements the card feed's closes on file verify, for a close stored after its statement: the gate's
 * own rule (`reconcileImportStatements`), which lets the feed's total stand wherever no printed total the
 * lines reproduce does, a successor's opening included. Run once the feed was held to the statements
 * (`assertFeedClosesMatchStatements`). Ends the notice of each one that stood unverified.
 */
export function verifyStatementsByFeedClose(accountId: number): void {
  const rows = db
    .prepare(
      `SELECT v.statement_id, s.currency, s.statement_date, s.period_to, ${minorAmountSql("s.monto_facturado_minor", "s.currency")} AS monto_facturado
       FROM cc_statement_verifications v JOIN cc_statements s ON s.id = v.statement_id
       WHERE s.account_id = ? AND (v.verified_by = 'successor_opening' OR (v.verified_by IS NULL AND v.unverified_kind <> 'figures_not_reproduced'))`
    )
    .all(accountId) as { statement_id: number; currency: string; statement_date: string; period_to: string | null; monto_facturado: number | null }[];
  const compared = rows.filter((s) =>
    feedCrossCheckComparesStatement(accountId, {
      billing_month: billingMonthForCcStatement(s) ?? s.statement_date,
      close_iso: optionalIso(s.period_to) ?? optionalIso(s.statement_date),
      currency: s.currency,
      // As the gate reads it: a printed zero is no billed total.
      monto_facturado: s.monto_facturado != null && s.monto_facturado > 0 ? s.monto_facturado : null,
    })
  );
  if (compared.length === 0) return;
  const ids = new Set(compared.map((s) => s.statement_id));
  const stood = unverifiedStatementsOf(accountId).filter((s) => ids.has(s.statement_id));
  const update = db.prepare(
    `UPDATE cc_statement_verifications SET verified_by = 'feed_close', unverified_kind = NULL, unverified_reason = NULL, successor_statement_id = NULL,
       updated_at = datetime('now') WHERE statement_id = ?`
  );
  for (const id of ids) update.run(id);
  endUnverifiedNoticesOf(stood);
}

/**
 * Every statement of the card that stands unverified and that no person accepted as it is
 * (`statementAcceptance.ts`), oldest first. The one reader here an acceptance counts for.
 */
export function standingUnverifiedStatements(accountId: number): CardStatementStandingUnverified[] {
  return unverifiedStatementsOf(accountId)
    .filter((s) => !isAccepted(s))
    .map(({ statement, card_last4, currency, billing_month, reason }) => ({ statement, card_last4, currency, billing_month, reason }));
}

/** The ids, among `statementIds`, of the statements with no verification on record. */
export function statementsWithoutVerification(statementIds: readonly number[]): Set<number> {
  const has = db.prepare(`SELECT 1 FROM cc_statement_verifications WHERE statement_id = ?`);
  return new Set(statementIds.filter((id) => has.get(id) == null));
}

/** The ids, among `statementIds`, of the statements recorded as printing no total to be held to. */
export function statementsWithNoPrintedTotal(statementIds: readonly number[]): Set<number> {
  const has = db.prepare(`SELECT 1 FROM cc_statement_verifications WHERE statement_id = ? AND verified_by IS NULL AND unverified_kind = 'no_printed_total'`);
  return new Set(statementIds.filter((id) => has.get(id) != null));
}

/** The ids, among `statementIds`, of the statements no figure of their own verified: what their lines on file may do since. */
export function unverifiedByItsFigures(statementIds: readonly number[]): Set<number> {
  const has = db.prepare(
    `SELECT 1 FROM cc_statement_verifications WHERE statement_id = ? AND verified_by IS NULL AND unverified_kind <> 'successor_differs'`
  );
  return new Set(statementIds.filter((id) => has.get(id) != null));
}
