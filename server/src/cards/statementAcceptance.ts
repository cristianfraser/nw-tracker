/**
 * «I have looked at this statement, its lines stand as they are»: a person's acceptance of a card
 * statement no check verified (`cc_statement_acceptances`), so an old scan that can never be verified
 * stops asking.
 *
 * An acceptance is no verification. It lives in its own table, and nothing that checks statements
 * reads it: the import gate, the successor check (`settleStatementChains`) and the backfill judge an
 * accepted statement as before, so a later one that breaks its chain is still refused. Its only
 * effect is that the statement leaves the standing list (`standingUnverifiedStatements`), which ends its
 * `card-statement-unverified` notice at once. Listed again, the import's next run raises a new one.
 *
 * It covers what was accepted and nothing else: {@link acceptanceBasis} is hashed again on every read,
 * so a changed line, printed figure or reason lists the statement again. A check that verifies the
 * statement later makes the acceptance moot; the row stays, unread.
 */
import crypto from "node:crypto";
import type { CardUnverifiedStatementDto, CardUnverifiedStatementsResponse, StatementUnverifiedKind } from "nw-tracker-contracts/dto/creditCard";
import type { AppMessagesAttentionResponse } from "nw-tracker-contracts/dto";
import { ingestNoticeConditionKey, ingestNoticeFamilyOfKey, unverifiedStatementNoticeSubject } from "nw-tracker-contracts";
import { resolveAppMessages } from "../appMessages.js";
import { billedByLinesOnFileMinor } from "../ccStatementImportReconcile.js";
import { db } from "../db.js";
import { fromMinorIn } from "../displayUnits.js";
import { InputError } from "../inputError.js";
import { billingMonthForCcStatement } from "./statementMonth.js";

/**
 * What may be accepted: a statement nothing on file could check. One whose lines disagree with a figure (its own, or the
 * next statement's opening) is wrong somewhere, and is repaired, not accepted. So is one whose reading is known to have
 * left something out ({@link readingIsIncomplete}).
 */
const ACCEPTABLE_KINDS: ReadonlySet<StatementUnverifiedKind> = new Set(["scan_misses_figure", "no_printed_total"]);

type UnverifiedRow = {
  statement_id: number;
  account_id: number;
  source_pdf: string;
  source_kind: string;
  card_last4: string | null;
  currency: string;
  layout: string;
  statement_date: string;
  period_from: string | null;
  period_to: string | null;
  pay_by: string | null;
  saldo_anterior_minor: number | null;
  abono_minor: number | null;
  compras_cargos_minor: number | null;
  deuda_total_minor: number | null;
  monto_facturado_minor: number | null;
  monto_pagado_anterior_minor: number | null;
  monto_pagado_anterior_date: string | null;
  unverified_kind: StatementUnverifiedKind;
  unverified_reason: string;
  opening_minor: number | null;
  lines_minor: number;
  reading_incomplete: number;
  successor_opening_minor: number | null;
  accepted_basis: string | null;
  accepted_at: string | null;
};

/** Whether the reading left something out and its lines stand as read: once a person completed them, they are judged as they stand. */
const readingIsIncomplete = (row: UnverifiedRow, onFileMinor: number): boolean =>
  row.unverified_kind === "no_printed_total" && row.reading_incomplete === 1 && onFileMinor === row.lines_minor;

function unverifiedRows(accountId: number | null): UnverifiedRow[] {
  return db
    .prepare(
      `SELECT v.statement_id, s.account_id, s.source_pdf, s.source_kind, s.card_last4, s.currency, s.layout, s.statement_date, s.period_from, s.period_to, s.pay_by,
              s.saldo_anterior_minor, s.abono_minor, s.compras_cargos_minor, s.deuda_total_minor, s.monto_facturado_minor,
              s.monto_pagado_anterior_minor, s.monto_pagado_anterior_date,
              v.unverified_kind, v.unverified_reason, v.opening_minor, v.lines_minor, v.reading_incomplete, t.opening_minor AS successor_opening_minor,
              a.basis AS accepted_basis, a.accepted_at
       FROM cc_statement_verifications v JOIN cc_statements s ON s.id = v.statement_id
       LEFT JOIN cc_statement_verifications t ON t.statement_id = v.successor_statement_id
       LEFT JOIN cc_statement_acceptances a ON a.statement_id = v.statement_id
       WHERE v.verified_by IS NULL AND (@account_id IS NULL OR s.account_id = @account_id)
       ORDER BY s.id`
    )
    .all({ account_id: accountId }) as UnverifiedRow[];
}

type BasisLine = {
  transaction_date: string | null;
  posting_date: string | null;
  merchant: string | null;
  amount_minor: number | null;
  currency: string;
  installment_flag: number;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
  cuota_amount_minor: number | null;
};

/**
 * What an acceptance is bound to, hashed: the statement's period and printed figures, what each of its
 * stored lines bills, and why no check verified it. Not the import fingerprint: that is of the document
 * as last imported, and a line can also change on file. Left out is what restates nothing of the
 * statement (its file name, the parser's row ids and raw text, the next period another source fills
 * in). Changing what is hashed here lapses every acceptance on file.
 */
function acceptanceBasis(row: UnverifiedRow, lines: readonly BasisLine[]): string {
  const head = [
    row.currency, row.layout, row.statement_date, row.period_from, row.period_to, row.pay_by,
    row.saldo_anterior_minor, row.abono_minor, row.compras_cargos_minor, row.deuda_total_minor, row.monto_facturado_minor,
    row.monto_pagado_anterior_minor, row.monto_pagado_anterior_date,
    row.unverified_kind, row.opening_minor, row.lines_minor, row.successor_opening_minor,
    // A scan's missed figure (a section's total) is stored nowhere else: its reason states it beside the parsed one.
    row.unverified_kind === "scan_misses_figure" ? row.unverified_reason : null,
  ];
  const body = lines
    .map((l) =>
      JSON.stringify([
        l.transaction_date, l.posting_date, l.merchant, l.amount_minor, l.currency, l.installment_flag, l.nro_cuota_current, l.nro_cuota_total,
        l.cuota_amount_minor,
      ])
    )
    .sort();
  return crypto.createHash("sha256").update([JSON.stringify(head), ...body].join("\n")).digest("hex").slice(0, 32);
}

function unverifiedStatementDtos(accountId: number | null): CardUnverifiedStatementDto[] {
  const linesOf = db.prepare(
    `SELECT transaction_date, posting_date, merchant, amount_minor, currency, installment_flag, nro_cuota_current, nro_cuota_total, cuota_amount_minor
     FROM cc_statement_lines WHERE statement_id = ?`
  );
  return unverifiedRows(accountId)
    .map((row) => {
      const lines = linesOf.all(row.statement_id) as BasisLine[];
      const basis = acceptanceBasis(row, lines);
      const onFileMinor = billedByLinesOnFileMinor({ ...row, id: row.statement_id });
      const incomplete = readingIsIncomplete(row, onFileMinor);
      return {
        statement_id: row.statement_id,
        account_id: row.account_id,
        statement: row.source_pdf,
        card_last4: row.card_last4,
        currency: row.currency,
        billing_month: billingMonthForCcStatement({ statement_date: row.statement_date, period_to: row.period_to }) ?? row.statement_date,
        kind: row.unverified_kind,
        can_accept: ACCEPTABLE_KINDS.has(row.unverified_kind) && !incomplete,
        reading_incomplete: incomplete,
        reason: row.unverified_reason,
        printed_opening: row.opening_minor == null ? null : fromMinorIn(row.opening_minor, row.currency),
        printed_billed: row.monto_facturado_minor == null ? null : fromMinorIn(row.monto_facturado_minor, row.currency),
        parsed_net: fromMinorIn(onFileMinor, row.currency),
        parsed_lines: lines.length,
        basis,
        acceptance: row.accepted_at == null ? null : { accepted_at: row.accepted_at, stands: row.accepted_basis === basis },
      };
    })
    .sort((a, b) => a.billing_month.localeCompare(b.billing_month) || a.statement.localeCompare(b.statement) || a.currency.localeCompare(b.currency));
}

/** Every statement of the card no check verified, accepted ones included, oldest first. */
export function unverifiedStatementsOf(accountId: number): CardUnverifiedStatementDto[] {
  return unverifiedStatementDtos(accountId);
}

export const isAccepted = (s: Pick<CardUnverifiedStatementDto, "acceptance">): boolean => s.acceptance?.stands === true;

/** Whether a person's acceptance of this statement stands. */
export function hasStandingAcceptance(statementId: number): boolean {
  const accepted = db.prepare(`SELECT s.account_id FROM cc_statement_acceptances a JOIN cc_statements s ON s.id = a.statement_id WHERE a.statement_id = ?`).get(statementId) as { account_id: number } | undefined;
  return accepted != null && unverifiedStatementsOf(accepted.account_id).some((s) => s.statement_id === statementId && isAccepted(s));
}

const noticeKeyOf = (s: CardUnverifiedStatementDto): string =>
  ingestNoticeConditionKey("card-statement-unverified", unverifiedStatementNoticeSubject(s.account_id, s));

/** Ends the statement's notice, unless another one its key names still stands: two of a card, currency and month share it. */
function endNoticeOf(statement: CardUnverifiedStatementDto): void {
  const key = noticeKeyOf(statement);
  if (unverifiedStatementDtos(null).some((s) => !isAccepted(s) && noticeKeyOf(s) === key)) return;
  resolveAppMessages(key);
}

/** Ends the notices of statements a check has just verified (as they were listed before it). */
export function endUnverifiedNoticesOf(statements: readonly CardUnverifiedStatementDto[]): void {
  for (const s of statements) endNoticeOf(s);
}

function requireStatementOf(accountId: number, statementId: number): void {
  if (db.prepare(`SELECT 1 FROM cc_statements WHERE id = ? AND account_id = ?`).get(statementId, accountId) == null) {
    throw new InputError(`account ${accountId} has no card statement ${statementId}`, 404);
  }
}

/**
 * Accepts one unverified statement as it was shown (`basis`). A statement a check verified has nothing
 * to accept, one whose figures disagree may not be accepted, and one that changed since it was shown
 * must be looked at again: each answers 409.
 */
export function acceptUnverifiedStatement(accountId: number, statementId: number, basis: string): CardUnverifiedStatementsResponse {
  return db.transaction(() => {
    requireStatementOf(accountId, statementId);
    const statement = unverifiedStatementsOf(accountId).find((s) => s.statement_id === statementId);
    if (statement == null) throw new InputError(`card statement ${statementId} does not stand unverified: there is nothing to accept`, 409, { code: "statement_not_unverified" });
    if (statement.reading_incomplete) throw new InputError(`the reading of card statement ${statementId} is incomplete: it cannot be accepted before its missing lines are on file`, 409, { code: "statement_not_acceptable" });
    if (!statement.can_accept) throw new InputError(`card statement ${statementId} disagrees with a printed figure (${statement.kind}): it cannot be accepted as it stands`, 409, { code: "statement_not_acceptable" });
    if (statement.basis !== basis) throw new InputError(`card statement ${statementId} changed since it was shown: look at it again`, 409, { code: "statement_changed" });
    if (!isAccepted(statement)) {
      db.prepare(
        `INSERT INTO cc_statement_acceptances (statement_id, basis, unverified_kind, unverified_reason) VALUES (?, ?, ?, ?)
         ON CONFLICT (statement_id) DO UPDATE SET basis = excluded.basis, unverified_kind = excluded.unverified_kind,
           unverified_reason = excluded.unverified_reason, accepted_by = excluded.accepted_by, accepted_at = excluded.accepted_at`
      ).run(statementId, basis, statement.kind, statement.reason);
    }
    endNoticeOf(statement);
    return { statements: unverifiedStatementsOf(accountId) };
  })();
}

/** Takes an acceptance back: the statement is listed again, and its notice returns at the import's next run. */
export function withdrawStatementAcceptance(accountId: number, statementId: number): CardUnverifiedStatementsResponse {
  requireStatementOf(accountId, statementId);
  if (db.prepare(`DELETE FROM cc_statement_acceptances WHERE statement_id = ?`).run(statementId).changes === 0) {
    throw new InputError(`card statement ${statementId} is not accepted`, 404);
  }
  return { statements: unverifiedStatementsOf(accountId) };
}

/**
 * Adds to each open `card-statement-unverified` condition of «Needs attention» the statements it is
 * about, matched by building each statement's key: a subject does not read back into one, and two
 * statements of a card, currency and month share theirs.
 */
export function withUnverifiedStatements(body: AppMessagesAttentionResponse): AppMessagesAttentionResponse {
  const asks = (key: string | null): key is string => key != null && ingestNoticeFamilyOfKey(key) === "card-statement-unverified";
  if (!body.open.some((entry) => asks(entry.message.condition_key))) return body;
  const byKey = new Map<string, CardUnverifiedStatementDto[]>();
  for (const s of unverifiedStatementDtos(null)) {
    const key = noticeKeyOf(s);
    byKey.set(key, [...(byKey.get(key) ?? []), s]);
  }
  return {
    ...body,
    open: body.open.map((entry) => {
      const key = entry.message.condition_key;
      const statements = asks(key) ? byKey.get(key) : undefined;
      return statements == null ? entry : { ...entry, unverified_statements: statements };
    }),
  };
}
