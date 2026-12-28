/**
 * The statements of a foreign-currency bank account (`bank_account.foreign_statements`: Santander's
 * «CUENTA CORRIENTE ME»), the document that writes the account's rows. The site's listing only
 * confirms them (`foreignAccountMovementsConfirm.ts`).
 *
 * Each line is first looked for on file (`findForeignAccountRow`: a wire booked from its notices, a
 * payment a person entered) and confirmed there, else inserted. Then the ledger must give the
 * printed balance before the first day and after every day, and what the statement leaves open must
 * be settled by something on file:
 *
 * - its **currency**, which it does not print: from the account's declared number, a broker's withdrawal
 *   request that names the number, or the notice of a wire it lists;
 * - the **year** of its days, when its period spans several (`foreignStatementDays.ts`): from a wire's
 *   notice with the same order number, the broker's request it pays, or a row on file for the same money.
 *
 * A statement that fails any of it is written nowhere (its savepoint rolls back) and the feeder sends
 * it again on every run. One that only lacks its currency or year is `waiting` for the evidence that
 * settles it, which is no failure until the feeder's limit on any wait passes (`ingest/src/pendingLimit.ts`); one the ledger, another statement or the evidence itself contradicts
 * is `refused`. Statements arrive in any order:
 * the money before the first one on file is an opening row, which an earlier statement replaces.
 * A statement missing between two is seen as an opening balance the ledger does not give, and refuses the later one.
 */
import { createHash } from "node:crypto";
import { addDaysIso, daysBetweenIso, normalizeAccountNumber } from "nw-tracker-contracts";
import type { BankAccountForeignStatementsApplyDetails, BankAccountForeignStatementsPayload, ForeignBankStatement } from "nw-tracker-contracts";
import { foreignAccountForNumber } from "./bankAccountNumbers.js";
import { mailUnconfirmedSql } from "./bankListedMovements.js";
import { movementNote } from "./checkingCartolaParse.js";
import { chileWallClockAt } from "./chileDate.js";
import { claimTransferLegForBankRow, lastPostingDayOf } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { fromMinorIn, isHomeCurrency, isLoadedCurrency, toMinorIn } from "./displayUnits.js";
import { findForeignAccountRow, foreignAccountRows } from "./foreignAccountRows.js";
import { resolveStatementDays } from "./foreignStatementDays.js";
import { settleIncomingWires } from "./incomingWires.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { deleteMovements, insertBankForeignMovement, insertMovement, movementWrite } from "./movementWrites.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import type { BankListingFacts } from "./movementListingFacts.js";

type Account = { accountId: number; currency: string };
type FileLog = BankAccountForeignStatementsApplyDetails["files"][number];
type StatementMovement = ForeignBankStatement["days"][number]["movements"][number];

/** Why a statement is not imported: it rolls its savepoint back and becomes the file's problem. */
class StatementRefusal extends Error {}
/** Nothing is wrong with the statement: what it does not print, no document on file says yet. */
class StatementWaits extends StatementRefusal {}

const daysOf = (s: ForeignBankStatement) => s.days;
const contentHash = (s: ForeignBankStatement): string =>
  createHash("sha256").update(JSON.stringify([s.period_from, s.period_to, s.opening_balance, s.closing_balance, s.days])).digest("hex");

/** What other documents say the currency of an account number is, or of the wires these statements list. */
function namedCurrencies(number: string, statements: readonly ForeignBankStatement[]): string[] {
  const out = new Set<string>();
  const same = (n: string | null) => n != null && normalizeAccountNumber(n) === normalizeAccountNumber(number);
  for (const r of db.prepare(`SELECT destination_account AS n, currency FROM broker_withdrawal_requests`).all() as { n: string; currency: string }[]) {
    if (same(r.n)) out.add(r.currency);
  }
  const notices = db.prepare(`SELECT beneficiary_account AS n, reference, amount, currency FROM incoming_wire_notices`).all() as {
    n: string | null;
    reference: string | null;
    amount: number;
    currency: string;
  }[];
  const wires = statements.flatMap((s) => daysOf(s).flatMap((d) => d.movements)).filter((m) => m.wire_reference != null);
  for (const r of notices) {
    if (same(r.n) || wires.some((m) => m.wire_reference === r.reference && m.amount === r.amount)) out.add(r.currency);
  }
  return [...out].filter((c) => isLoadedCurrency(c) && !isHomeCurrency(c));
}

/** Why no account can be told for the number: only a currency nothing names yet is waited for. */
function noAccountReason(number: string, named: readonly string[]): StatementRefusal {
  const shown = `account ·${number.slice(-4)}`;
  if (named.length === 0) {
    return new StatementWaits(
      `it prints no currency, and nothing on file says which one ${shown} is held in: the bank's balances step, or the mail of a wire to it, does`
    );
  }
  const codes = named.map((c) => c.toUpperCase()).join(", ");
  return new StatementRefusal(
    named.length > 1
      ? `it prints no currency, and the documents on file name several for ${shown}: ${codes}`
      : `${shown} is held in ${codes}, and several accounts in ${codes} declare no number: which one it is, a person has to say`
  );
}

/** The dates among `dates` that something on file proves the movement happened on. */
function provedDates(account: Account, mv: StatementMovement, dates: readonly string[]): string[] {
  if (mv.wire_reference != null) {
    const days = db
      .prepare(`SELECT value_date, amount FROM incoming_wire_notices WHERE reference = ? AND currency = ?`)
      .all(mv.wire_reference, account.currency) as { value_date: string; amount: number }[];
    const near = MATCH_WINDOWS.incoming_wire_notices.daysAfter;
    const named = dates.filter((d) => days.some((n) => n.amount === mv.amount && Math.abs(daysBetweenIso(n.value_date, d)) <= near));
    if (named.length > 0) return named;
    // No mail of the wire: the broker's own request says when it would pay that money into this account.
    const requests = db
      .prepare(
        `SELECT q.requested_at, q.due_on, q.net_amount AS amount, q.destination_account FROM broker_withdrawal_requests q
         WHERE q.currency = ?`
      )
      .all(account.currency) as { requested_at: string; due_on: string; amount: number; destination_account: string }[];
    const number = (db.prepare(`SELECT number FROM bank_account_numbers WHERE account_id = ?`).get(account.accountId) as { number: string }).number;
    const asked = dates.filter((d) =>
      requests.some(
        (q) =>
          q.amount === mv.amount &&
          normalizeAccountNumber(q.destination_account) === normalizeAccountNumber(number) &&
          d >= chileWallClockAt(new Date(q.requested_at)).ymd &&
          d <= addDaysIso(q.due_on, MATCH_WINDOWS.incoming_wire_request.daysAfter)
      )
    );
    if (asked.length > 0) return asked;
  }
  return dates.filter((d) => findForeignAccountRow(account.accountId, account.currency, d, mv.amount, new Set()) != null);
}

function resolvedDays(account: Account, s: ForeignBankStatement): string[] {
  const days = daysOf(s).map((d) => ({
    dates: d.dates,
    proved: d.dates.length === 1 ? d.dates : [...new Set(d.movements.flatMap((m) => provedDates(account, m, d.dates)))],
  }));
  const resolved = resolveStatementDays(days);
  if (resolved === "contradicted") {
    throw new StatementRefusal(
      `its days, oldest first as printed, fit no dates of its period ${s.period_from}..${s.period_to}: ${days.map((d) => (d.proved.length === 1 ? `${d.proved[0]} (on file)` : d.dates.join(" / "))).join("; ")}. ` +
        `A movement on file has the wrong day, or the statement was misread`
    );
  }
  if (resolved !== "open") return resolved;
  const open = days.filter((d) => d.dates.length > 1).map((d) => d.dates.join(" / "));
  throw new StatementWaits(
    `its period ${s.period_from}..${s.period_to} spans years and it prints no year: nothing on file says which of ${open.join("; ")} its rows are. ` +
      `Enter one of its movements by hand on its real day and it imports on the next run`
  );
}

type OnFile = { id: number; document: string; period_from: string; period_to: string; content_sha256: string; opening_minor: number; opening_movement_id: number | null };

const stmtOnFile = db.prepare(
  `SELECT id, document, period_from, period_to, content_sha256, opening_minor, opening_movement_id FROM foreign_account_statements WHERE account_id = ? ORDER BY period_to`
);
const insStatement = db.prepare(
  `INSERT INTO foreign_account_statements (account_id, currency, document, period_from, period_to, opening_minor, closing_minor, content_sha256, opening_movement_id)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const insRow = db.prepare(
  `INSERT INTO foreign_account_statement_rows (statement_id, position, posted_on, currency, amount_minor, wire_reference, movement_id) VALUES (?, ?, ?, ?, ?, ?, ?)`
);

/**
 * The balance the ledger gives through `day`, by bank day. A row no statement lists counts only
 * once the bank can no longer post it later, and one written from mail only once a bank document lists it.
 */
function balanceThrough(rows: readonly LedgerRow[], day: string): number {
  return rows.reduce((sum, r) => (r.bank_day <= day && (r.listed || lastPostingDayOf(r.bank_day) <= day) ? sum + r.signed_minor : sum), 0);
}

type LedgerRow = { id: number; bank_day: string; signed_minor: number; listed: boolean; occurred_on: string };

function ledgerRows(account: Account): LedgerRow[] {
  const listed = new Set(
    (
      db
        .prepare(
          `SELECT r.movement_id AS id FROM foreign_account_statement_rows r JOIN foreign_account_statements s ON s.id = r.statement_id WHERE s.account_id = @a AND r.movement_id IS NOT NULL
           UNION SELECT opening_movement_id FROM foreign_account_statements WHERE account_id = @a AND opening_movement_id IS NOT NULL`
        )
        .all({ a: account.accountId }) as { id: number }[]
    ).map((r) => r.id)
  );
  const mailed = db.prepare(`SELECT 1 FROM movements m WHERE m.id = ? AND (${mailUnconfirmedSql("m")})`);
  return foreignAccountRows(account.accountId, account.currency)
    .filter((r) => r.signed_minor !== 0 && (listed.has(r.id) || mailed.get(r.id) == null))
    .map((r) => ({ id: r.id, bank_day: r.bank_day, signed_minor: r.signed_minor, listed: listed.has(r.id), occurred_on: r.occurred_on }));
}

function assertLedgerAgrees(account: Account, s: ForeignBankStatement, days: readonly string[]): void {
  const rows = ledgerRows(account);
  const money = (minor: number) => `${account.currency.toUpperCase()} ${fromMinorIn(minor, account.currency)}`;
  const strays = rows.filter((r) => !r.listed && days.length > 0 && r.bank_day >= s.period_from && r.bank_day <= s.period_to);
  const stray = strays.length > 0 ? `; it does not list movement(s) ${strays.map((r) => `${r.id} (${r.occurred_on})`).join(", ")}, dated in its period` : "";
  const first = days[0] ?? s.period_to;
  const before = days.length > 0 ? balanceThrough(rows, addDaysIso(first, -1)) : balanceThrough(rows, first);
  const opening = toMinorIn(s.opening_balance, account.currency);
  if (before !== opening) {
    const previous = (stmtOnFile.all(account.accountId) as OnFile[]).filter((o) => o.period_to < s.period_to).pop();
    const gap = previous && previous.period_to < addDaysIso(s.period_from, -1) ? `; the statement(s) between ${previous.period_to} and ${s.period_from} are not on file` : "";
    throw new StatementRefusal(`it opens at ${money(opening)}, the ledger gives ${money(before)} before ${first}${gap}${stray}`);
  }
  s.days.forEach((d, i) => {
    const through = balanceThrough(rows, days[i]!);
    const printed = toMinorIn(d.closing_balance, account.currency);
    if (through !== printed) throw new StatementRefusal(`it prints a balance of ${money(printed)} on ${days[i]}, the ledger gives ${money(through)}${stray}`);
  });
  const closing = toMinorIn(s.closing_balance, account.currency);
  const through = balanceThrough(rows, s.period_to);
  if (through !== closing) throw new StatementRefusal(`it closes at ${money(closing)}, the ledger gives ${money(through)}${stray}`);
}

/** The statement on file after this one must still open at what the ledger gives before it. */
function assertReachesNext(account: Account, s: ForeignBankStatement, next: OnFile): void {
  if (toMinorIn(s.closing_balance, account.currency) === next.opening_minor) return;
  throw new StatementRefusal(
    `it closes at a balance ${next.document} does not open with` +
      (next.period_from > addDaysIso(s.period_to, 1) ? `: the statement(s) between ${s.period_to} and ${next.period_from} are not on file` : "")
  );
}

function importStatement(account: Account, s: ForeignBankStatement): { imported: number; confirmed: number } | "on_file" {
  const { accountId, currency } = account;
  const onFile = stmtOnFile.all(accountId) as OnFile[];
  const hash = contentHash(s);
  const same = onFile.find((o) => o.period_from === s.period_from && o.period_to === s.period_to);
  if (same?.content_sha256 === hash) return "on_file";
  if (same) throw new StatementRefusal(`${same.document} states the same period differently`);
  const over = onFile.find((o) => o.period_from < s.period_to && s.period_from < o.period_to);
  if (over) throw new StatementRefusal(`its period ${s.period_from}..${s.period_to} overlaps ${over.document} (${over.period_from}..${over.period_to})`);

  const days = resolvedDays(account, s);
  const month = s.period_to.slice(0, 7);
  // An earlier statement than the first on file: the money before that one is this one's to state.
  const later = onFile.find((o) => o.period_from >= s.period_to);
  if (later?.opening_movement_id != null) deleteMovements([later.opening_movement_id]);
  const isFirst = !onFile.some((o) => o.period_to <= s.period_from);
  const opening = toMinorIn(s.opening_balance, currency);
  const beforeFirst = addDaysIso(s.period_from, -1);
  const openingNote = `import:cartola|opening|${beforeFirst}|saldo inicial de ${s.document}`;
  const openingId =
    isFirst && opening > 0 && !foreignAccountRows(accountId, currency).some((r) => r.bank_day < (days[0] ?? s.period_to))
      ? insertMovement({
          accountId,
          amount: s.opening_balance,
          currency,
          occurredOn: beforeFirst,
          note: openingNote,
          flowKind: FLOW_KIND_OPENING_BALANCE,
          evidence: { kind: "cartola_anchor", documentKey: openingNote },
        })
      : null;

  const statementId = Number(
    insStatement.run(accountId, currency, s.document, s.period_from, s.period_to, opening, toMinorIn(s.closing_balance, currency), hash, openingId).lastInsertRowid
  );
  const consumed = new Set<number>(
    (
      db
        .prepare(
          `SELECT r.movement_id AS id FROM foreign_account_statement_rows r JOIN foreign_account_statements s ON s.id = r.statement_id
           WHERE s.account_id = ? AND r.movement_id IS NOT NULL`
        )
        .all(accountId) as { id: number }[]
    ).map((r) => r.id)
  );
  let position = 0;
  let imported = 0;
  s.days.forEach((d, i) => {
    const day = days[i]!;
    for (const mv of d.movements) {
      let id = findForeignAccountRow(accountId, currency, day, mv.amount, consumed);
      const note = movementNote(month, mv.branch, mv.description, mv.document_no, { occurredOn: day, amountMinor: toMinorIn(mv.amount, currency), cartolaIndex: position });
      const listed: BankListingFacts = { bank_day: day, description: mv.description.slice(0, 180).trim(), document_no: mv.document_no, period_month: month, branch: mv.branch, position };
      if (id != null) claimTransferLegForBankRow(id, accountId, day, { documentKey: note, listed });
      else {
        id = insertBankForeignMovement({
          accountId,
          amount: mv.amount,
          currency,
          occurredOn: day,
          note,
          listed,
        });
        imported++;
      }
      consumed.add(id);
      insRow.run(statementId, position, day, currency, toMinorIn(mv.amount, currency), mv.wire_reference, id);
      position++;
    }
  });
  assertLedgerAgrees(account, s, days);
  if (later) assertReachesNext(account, s, later);
  return { imported, confirmed: position - imported };
}

/** Applies each statement in its own savepoint, oldest first, then books the wires they list (the cards wait for `foreignCardPayments.ts`). */
export function applyForeignBankStatements(payload: BankAccountForeignStatementsPayload): BankAccountForeignStatementsApplyDetails {
  return movementWrite(() => {
    const { issuer, number } = payload.account;
    const account = foreignAccountForNumber(issuer, number, () => namedCurrencies(number, payload.statements));
    const statements = [...payload.statements].sort((a, b) => a.period_to.localeCompare(b.period_to));
    const files = statements.map(
      (s): FileLog => ({
        file: `pdf:${s.document}`,
        period_month: s.period_to.slice(0, 7),
        status: "imported",
        movements_parsed: s.days.reduce((n, d) => n + d.movements.length, 0),
        movements_imported: 0,
        movements_confirmed: 0,
        error: null,
        problems: [],
      })
    );
    const attempt = (s: ForeignBankStatement, log: FileLog): void => {
      try {
        if (!account) throw noAccountReason(number, namedCurrencies(number, payload.statements));
        const done = db.transaction(() => importStatement(account, s))();
        if (done === "on_file") log.status = "skipped_already_imported";
        else {
          log.movements_imported = done.imported;
          log.movements_confirmed = done.confirmed;
          log.status = "imported";
          log.problems = [];
        }
      } catch (err) {
        if (!(err instanceof StatementRefusal)) throw err;
        log.status = err instanceof StatementWaits ? "waiting" : "refused";
        log.problems = [err.message];
      }
    };
    statements.forEach((s, i) => attempt(s, files[i]!));
    const isOpen = (log: FileLog) => log.status === "refused" || log.status === "waiting";
    // One imported may be the month a refused one waited for, on either side of it: try those again until none gains.
    for (let gained = files.some((f) => f.status === "imported"); gained; ) {
      gained = false;
      statements.forEach((s, i) => {
        const log = files[i]!;
        if (!isOpen(log)) return;
        attempt(s, log);
        gained ||= !isOpen(log);
      });
    }
    const report = files.map((f) => `foreign checking: ${f.file} ${f.status}${f.status === "imported" ? ` (${f.movements_imported} added, ${f.movements_confirmed} already in the ledger)` : ""}`);
    if (account) {
      // A wire only its statement line proves is booked now, and one booked from mail is that line's.
      const wires = settleIncomingWires();
      report.push(...wires.bookings.booked.map((b) => `  wire of ${b.value_date} booked from the broker (movement ${b.transfer_movement_id})`));
    }
    return { account_id: account?.accountId ?? null, files, report };
  });
}
