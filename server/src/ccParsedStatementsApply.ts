import Database from "better-sqlite3";
import {
  parseDdMmYyToIso,
  type CardCanonicalStatement,
  type CardLineRemovedWithoutPair,
  type CardStatementHeld,
  type CardStatementUnverifiedLines,
  type CardStatementsApplyDetails,
} from "nw-tracker-contracts";
import { currentAppMessageJobId, insertAppMessage } from "./appMessages.js";
import type { CcIssuerSlug } from "./ccIssuers.js";
import { groupInstallmentLoanChains, statementKeysOf } from "./ccInstallmentLedgerMerge.js";
import { cardAccountsForStatements, cardLast4OfStatement } from "./cards/documentAccount.js";
import { openReplacement, replaceOpenReplacements, saidToBeTwoCards } from "./cards/cardReplacements.js";
import { noteCardLineFinancingLinks, withCardLineSession } from "./cards/lineWriteSession.js";
import { cardOwesNothingToday } from "./cards/idleSettled.js";
import { cardAccountsOfOneCard, cardsWithSeveralAccounts, issuerOfStatement, placeNewPlastics, unplaceablePlastics } from "./cards/newPlastics.js";
import { joinCardAccounts } from "./cards/joinCardAccounts.js";
import { replaceStatementLines } from "./cards/statementLinePlanApply.js";
import { removedCardLineReport } from "./cards/removedCardLines.js";
import { copiesFoldedReport, foldConflictReport } from "./cards/foldedCardLines.js";
import { requestExpenseLinkSync, runPendingExpenseLinkSync, withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { filterUnchangedStatements } from "./ccStatementFingerprint.js";
import { buildCcStatementImportAccountLog, logCcStatementImportRun, type CcStatementImportAccountLog } from "./ccStatementImportLog.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { documentLateIsRecent, documentLateOn } from "./documentLateDays.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";
import { reconcileImportStatements } from "./ccStatementImportReconcile.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "./ccStatementSourceKind.js";
import { resolveCcStatementHeader } from "./ccStatementsImport.js";
import { noteIncompleteReading, recordLinesOnFile, recordStatementVerifications, settleStatementChains, standingUnverifiedStatements, statementsWithNoPrintedTotal, statementsWithoutVerification, unverifiedByItsFigures } from "./cards/statementVerification.js";
import { isAccepted, unverifiedStatementsOf } from "./cards/statementAcceptance.js";
import { requireLoadedCurrency } from "./ingestCurrencies.js";
import { requireCardCurrency } from "./cards/cardCurrencies.js";

/**
 * Canonical card statements (`card.statement` statements, the demo's) → the ledger, merging: each statement goes
 * to its card account by its plastic (`cards/documentAccount.ts`), and per account only the
 * statements whose content changed since their last import are re-imported
 * (`ccStatementFingerprint.ts`) . Each account's changed statements go
 * through the card-line funnel's `replaceStatementLines` together (one call), as they always have: reconcile
 * gates, installment ledger, web-paste supersede, traspaso links and valuation re-sync included.
 *
 * A plastic no account carries is the next one of a card it continues, or a new card with an account
 * of its own (`cards/newPlastics.ts`).
 *
 * Two ways in. {@link applyCanonicalCardStatements} is all or nothing: lines no card account takes are a
 * problem and nothing is written, and a gate that refuses a statement throws. {@link importCardStatements},
 * what `card.statement` runs, leaves out only the statements that cannot be imported and says why.
 */

export type ApplyParsedCcStatementsOptions = {
  dryRun: boolean;
  /** Restrict to one card account (maintenance runs). */
  accountId?: number;
  /** Restrict to the cards of one issuer (maintenance runs). */
  issuer?: CcIssuerSlug;
  /** The whole corpus, when `statements` are a part of it: the links between plastics are read from it. */
  corpus?: readonly CardCanonicalStatement[];
};

/** A card master's report label: its plastic's last four (the config row every master has) and its name. */
function accountLabelForId(accountId: number): string {
  const row = db
    .prepare(
      `SELECT a.name, c.card_last4 FROM accounts a
       LEFT JOIN credit_card_account_config c ON c.account_id = a.id WHERE a.id = ?`
    )
    .get(accountId) as { name: string; card_last4: string | null } | undefined;
  if (!row) throw new Error(`card statements: account ${accountId} not found`);
  const last4 = row.card_last4?.trim();
  if (!last4) throw new Error(`card statements: account ${accountId} has no card_last4 (credit_card_account_config)`);
  return `${last4} ${row.name}`.trim();
}

export function applyCanonicalCardStatements(
  statements: readonly CardCanonicalStatement[],
  opts: ApplyParsedCcStatementsOptions
): CardStatementsApplyDetails {
  // Every currency must be one the app knows; which ones a card takes is its issuer's (checked per
  // account once the statements are routed).
  for (const st of statements) {
    requireLoadedCurrency(st.currency, "card statement");
    for (const line of st.lines) requireLoadedCurrency(line.currency, "card statement line");
  }
  // Every card's write asks for the expense-link sync: one, when the corpus is in.
  return withExpenseLinkSyncDeferred(() => applyStatements(statements, opts));
}

/**
 * Imports the corpus leaving out only the statements that cannot be imported, each with its reason
 * (`held`): none stops another, another card, or its card's account. A held statement is not on file, so
 * the next import tries it again.
 *
 * The whole corpus is tried first, as one write. Only when it is refused is it tried in halves, older
 * statements first and the statements of one close together, each half in a savepoint, down to the one
 * that is refused. Each try builds the expense lines too: they read every card, and one they cannot read
 * would otherwise throw at the end of the document and take everything back.
 *
 * What is wrong with the data on file, and not with a statement, throws: every try would fail on it and
 * each statement would be blamed. Refusals that look like a fault of the reader ({@link readerFault}) are
 * problems, so the step fails, and what could be imported stays.
 *
 * Accounts the corpus now proves to be one card are joined first ({@link joinCardAccounts}).
 */
export function importCardStatements(statements: readonly CardCanonicalStatement[]): CardStatementsApplyDetails {
  const joins = joinCardsWithSeveralAccounts(statements);
  const attempt = (part: readonly CardCanonicalStatement[]) =>
    inSavepoint(() => {
      const details = applyCanonicalCardStatements(part, { dryRun: false, corpus: statements });
      if (details.problems.length === 0) runPendingExpenseLinkSync();
      return details;
    });
  const first = attempt(statements);
  let result: CardStatementsApplyDetails;
  if ("value" in first && first.value.problems.length === 0) {
    result = first.value;
  } else {
    requestExpenseLinkSync();
    runPendingExpenseLinkSync();
    result = importInParts(statements, attempt);
  }
  // A card that was or may have been replaced is in doubt until it is known to owe nothing: the newer one may hold its debt.
  const pairs = cardAccountsOfOneCard(statements).filter((c) => !saidToBeTwoCards(c.older_account_id, c.newer_account_id));
  const owing = pairs.filter((c) => !cardOwesNothingToday(c.older_account_id));
  for (const id of replaceOpenReplacements(owing)) withCardLineSession(id, "a replacement in doubt", () => noteCardLineFinancingLinks(id));
  const split = pairs
    .filter((c) => c.proven || owing.includes(c))
    .map((c) => ({ ...c, debt_unknown: openReplacement(c.older_account_id) != null }));
  return { ...result, report: [...joins, ...result.report], ...(split.length > 0 ? { split_cards: split } : {}) };
}

/**
 * Whether nobody saw these accounts apart: all but one of them at most were made by the run that joins them, since its
 * documents came in an order that says only later they are one card.
 */
function madeByThisRun(accounts: readonly number[]): boolean {
  const older = db
    .prepare(
      `SELECT COUNT(*) FROM accounts a JOIN jobs j ON j.id = ?
       WHERE a.id IN (${accounts.map(() => "?").join(",")}) AND a.created_at < datetime(j.started_at)`
    )
    .pluck();
  const job = currentAppMessageJobId();
  return job != null && (older.get(job, ...accounts) as number) <= 1;
}

/**
 * Joins the accounts of each card that has more than one, and says so: a notification, already read when the plastic was
 * replaced too long ago to be news (whatever order its statements came in, the app then asks for the same attention), and
 * only a log when nobody saw two accounts ({@link madeByThisRun}). Accounts in doubt, or that cannot be joined, stay two,
 * and are named as `split_cards`.
 */
function joinCardsWithSeveralAccounts(statements: readonly CardCanonicalStatement[]): string[] {
  return cardsWithSeveralAccounts(statements).map(({ shown, accounts, doubt, replaced_on }) => {
    if (doubt != null) return `# cards ${shown} are one and keep accounts ${accounts.join(", ")}: ${doubt}`;
    const joined = inSavepoint(() => {
      const unseen = madeByThisRun(accounts);
      const account = accounts.reduce((a, b) => joinCardAccounts(a, b));
      insertAppMessage(
        unseen ? "log" : "notification",
        "Card accounts joined",
        `Cards ${shown} are one card by their statements: their ${accounts.length} accounts are now one, with everything filed on each. If they are two cards, restore a backup from before this message.`,
        { read: !documentLateIsRecent("cc_statement", replaced_on.slice(0, 7), chileCalendarTodayYmd()) }
      );
      return account;
    });
    return "value" in joined
      ? `# cards ${shown} are one: accounts ${accounts.join(", ")} joined as ${joined.value}`
      : `# cards ${shown} are one and keep accounts ${accounts.join(", ")}: ${joined.reason}`;
  });
}

type Refusal = { reason: string; crashed: boolean };
type Attempt = (part: readonly CardCanonicalStatement[]) => { value: CardStatementsApplyDetails } | Refusal;

/** More refused statements than this are one fault of the reader, not that many bad statements. */
const REFUSED_STATEMENTS_MAX = 5;

/** The problems of an import whose refusals point at the code that reads statements rather than at them. */
function readerFault(refused: readonly CardStatementHeld[], crashed: readonly CardStatementHeld[], importedAny: boolean): string[] {
  const name = (h: CardStatementHeld) => `${h.document} (${h.currency.toUpperCase()} ${h.close.slice(0, 7)}): ${h.reason}`;
  if (refused.length > REFUSED_STATEMENTS_MAX || (!importedAny && refused.length > 0)) {
    return [`${refused.length} card statements are refused${importedAny ? "" : " and none is imported"}; the first: ${name(refused[0]!)}`];
  }
  return crashed.map((h) => `the import crashed on ${name(h)}`);
}

function importInParts(statements: readonly CardCanonicalStatement[], attempt: Attempt): CardStatementsApplyDetails {
  const done: CardStatementsApplyDetails[] = [];
  let held: { statement: CardCanonicalStatement; row: CardStatementHeld; crashed: boolean }[] = [];
  const closeOf = (s: CardCanonicalStatement): string => {
    const iso = parseDdMmYyToIso(s.close);
    if (!iso) throw new Error(`card statement ${s.document}: close «${s.close}» is not a date`);
    return iso;
  };
  const hold = (s: CardCanonicalStatement, why: CardStatementHeld["why"], reason: string, crashed = false) =>
    held.push({
      statement: s,
      crashed,
      row: {
        document: s.document,
        card_last4: cardLast4OfStatement(s),
        currency: s.currency,
        close: closeOf(s),
        why,
        notify: why === "refused" || documentLateOn("cc_statement", closeOf(s).slice(0, 7)) <= chileCalendarTodayYmd(),
        reason,
      },
    });

  const unplaced = new Map(unplaceablePlastics(statements).map((u) => [u.last4, u]));
  const byClose = new Map<string, CardCanonicalStatement[]>();
  for (const s of statements) {
    const u = unplaced.get(cardLast4OfStatement(s));
    if (u) {
      hold(s, u.why, u.reason);
      continue;
    }
    const key = `${closeOf(s)}|${cardLast4OfStatement(s)}`;
    byClose.set(key, [...(byClose.get(key) ?? []), s]);
  }
  const importClosesOf = (closes: readonly (readonly CardCanonicalStatement[])[]): void => {
    const part = closes.flat();
    if (part.length === 0) return;
    const [only] = part;
    const orphan = newPlasticWithoutItsStatement(part);
    if (orphan && part.length === 1) {
      hold(only!, "waits", orphan);
      return;
    }
    const tried: ReturnType<Attempt> = orphan ? { reason: orphan, crashed: false } : attempt(part);
    if ("value" in tried && tried.value.problems.length === 0) {
      done.push(tried.value);
      return;
    }
    if (part.length === 1) {
      if ("value" in tried) hold(only!, "refused", tried.value.problems.join("\n"));
      else hold(only!, "refused", tried.reason, tried.crashed);
      return;
    }
    const units = closes.length > 1 ? closes : part.map((s) => [s]);
    const half = Math.ceil(units.length / 2);
    importClosesOf(units.slice(0, half));
    importClosesOf(units.slice(half));
  };
  importClosesOf([...byClose].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group));

  // One refused for want of a statement tried after it goes in now, so the order of the parts decides nothing.
  const refusedRows = () => held.filter((h) => h.row.why === "refused").map((h) => h.row);
  while (done.length > 0 && held.length > 0 && refusedRows().length <= REFUSED_STATEMENTS_MAX) {
    const before = held;
    held = before.filter((h) => unplaced.has(h.row.card_last4));
    for (const h of before) if (!unplaced.has(h.row.card_last4)) importClosesOf([[h.statement]]);
    if (held.length === before.length) break;
  }

  const rows = held.map((h) => h.row);
  const problems = readerFault(refusedRows(), held.filter((h) => h.crashed).map((h) => h.row), done.length > 0);
  const report = done.flatMap((d) => d.report);
  for (const h of rows) report.push(`# held (${h.why}) — ${h.document} (${h.currency.toUpperCase()} ${h.close.slice(0, 7)}): ${h.reason}`);
  return { applied: done.some((d) => d.applied), accounts: mergedAccounts(done), report, problems, ...(rows.length > 0 ? { held: rows } : {}) };
}

/** One row per account from the parts that wrote it; what stands unverified is as the last part left it. */
function mergedAccounts(parts: readonly CardStatementsApplyDetails[]): CardStatementsApplyDetails["accounts"] {
  const byAccount = new Map<number, CardStatementsApplyDetails["accounts"][number]>();
  for (const row of parts.flatMap((p) => p.accounts)) {
    const had = byAccount.get(row.account_id);
    if (!had) {
      byAccount.set(row.account_id, row);
      continue;
    }
    const { unverified_standing: _before, ...sums } = had;
    byAccount.set(row.account_id, {
      ...sums,
      label: row.label,
      statements_unchanged: had.statements_unchanged + row.statements_unchanged,
      statements_imported: had.statements_imported + row.statements_imported,
      lines_inserted: had.lines_inserted + row.lines_inserted,
      lines_restated: had.lines_restated + row.lines_restated,
      lines_skipped_duplicate: had.lines_skipped_duplicate + row.lines_skipped_duplicate,
      lines_skipped_installment_overlap: had.lines_skipped_installment_overlap + row.lines_skipped_installment_overlap,
      purchase_upserts: had.purchase_upserts + row.purchase_upserts,
      payment_upserts: had.payment_upserts + row.payment_upserts,
      removed_without_pair: [...had.removed_without_pair, ...row.removed_without_pair],
      unverified_lines: [...had.unverified_lines, ...row.unverified_lines],
      ...(row.unverified_standing ? { unverified_standing: row.unverified_standing } : {}),
    });
  }
  return [...byAccount.values()];
}

/**
 * Runs a write that can be refused: refused, all of it goes back and the reason is returned. A database
 * that cannot be written (full, locked, damaged) refuses nothing: that throws.
 */
function inSavepoint<T>(write: () => T): { value: T } | Refusal {
  try {
    return { value: db.transaction(write)() };
  } catch (e) {
    if (e instanceof Database.SqliteError && !e.code.startsWith("SQLITE_CONSTRAINT")) throw e;
    forgetRolledBackSavepoint();
    const crashed = e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError;
    return { reason: e instanceof Error ? e.message : String(e), crashed };
  }
}

/**
 * Why a part cannot be tried: it has a plastic on no account yet without its primary-currency statement,
 * the only one that makes an account (the corpus has it, but it was refused or comes in a later part).
 */
function newPlasticWithoutItsStatement(part: readonly CardCanonicalStatement[]): string | null {
  for (const last4 of cardAccountsForStatements(part).unknownLast4) {
    const own = part.filter((s) => cardLast4OfStatement(s) === last4);
    const { primary } = issuerOfStatement(own[0]!).statement_currencies;
    if (!own.some((s) => s.currency === primary)) return `card ·${last4} is new and its ${primary.toUpperCase()} statement is not imported`;
  }
  return null;
}

function applyStatements(
  statements: readonly CardCanonicalStatement[],
  opts: ApplyParsedCcStatementsOptions
): CardStatementsApplyDetails {
  const report: string[] = [];
  const problems: string[] = [];
  const only = { accountId: opts.accountId, issuer: opts.issuer };
  let discovery = cardAccountsForStatements(statements, only);
  // A run restricted to some cards, or one that writes nothing, creates none.
  if (!opts.dryRun && opts.accountId == null && opts.issuer == null) {
    const placed = placeNewPlastics(opts.corpus ?? statements, discovery.unknownLast4);
    report.push(...placed.report);
    problems.push(...placed.unplaced.map((u) => u.reason));
    if (placed.accounts.size > 0) discovery = cardAccountsForStatements(statements, { ...only, placed: placed.accounts });
  }
  const accountIds = discovery.accountIds;
  if (accountIds.length === 0) {
    problems.push(
      "no card account takes any line: lines need a card_last4 (or a last4 in source_pdf) a card account carries" +
        (discovery.unknownLast4.length > 0 ? ` (unknown: ${discovery.unknownLast4.join(", ")})` : "")
    );
    return { applied: false, accounts: [], report, problems };
  }
  for (const id of accountIds) {
    if (!db.prepare(`SELECT id FROM accounts WHERE id = ?`).get(id)) throw new Error(`Account ${id} not found.`);
  }
  report.push(`# import targets (${accountIds.length}): ${accountIds.map((id) => `${id} (${accountLabelForId(id)})`).join("; ")}`);
  if (discovery.unknownLast4.length > 0) {
    problems.push(
      `${discovery.linesUnknownCard} line(s) carry a card no account takes (last4 ${discovery.unknownLast4.join(", ")})`
    );
  }
  if (discovery.linesWithoutCard > 0) report.push(`# lines without a card_last4 / source_pdf last4: ${discovery.linesWithoutCard}`);
  // A card bills in the currencies its issuer declares, and only those — checked for every card
  // before any is written.
  for (const accountId of accountIds) {
    for (const st of discovery.byAccount.get(accountId) ?? []) {
      requireCardCurrency(st.currency, accountId, "card statement");
      for (const line of st.lines) requireCardCurrency(line.currency, accountId, "card statement line");
    }
  }
  const write = !opts.dryRun && problems.length === 0;

  const accounts: CardStatementsApplyDetails["accounts"] = [];
  const runLog: CcStatementImportAccountLog[] = [];
  for (const accountId of accountIds) {
    const accountStatements = discovery.byAccount.get(accountId) ?? [];
    if (accountStatements.length === 0) {
      report.push(`# skip account ${accountId}: no lines for this card`);
      continue;
    }
    const row = {
      account_id: accountId,
      label: accountLabelForId(accountId),
      statements_unchanged: 0,
      statements_imported: 0,
      lines_inserted: 0,
      lines_restated: 0,
      lines_skipped_duplicate: 0,
      lines_skipped_installment_overlap: 0,
      purchase_upserts: 0,
      payment_upserts: 0,
      removed_without_pair: [] as CardLineRemovedWithoutPair[],
      unverified_lines: [] as CardStatementUnverifiedLines[],
    } as CardStatementsApplyDetails["accounts"][number];
    const filtered = filterUnchangedStatements(accountId, accountStatements);
    row.statements_unchanged = filtered.skippedKeys.length;
    if (filtered.changed.length === 0) {
      report.push(`# account ${accountId}: all ${row.statements_unchanged} statement(s) unchanged — skipped`);
      if (write) reportStandingUnverified(accountId, accountStatements, row, report);
      accounts.push(row);
      continue;
    }
    row.statements_imported = filtered.changed.length;
    if (row.statements_unchanged > 0) {
      report.push(`# account ${accountId}: ${row.statements_unchanged} statement(s) unchanged, importing ${row.statements_imported}`);
    }

    let statementsMerged = 0;
    if (write) {
      const merged = replaceStatementLines(accountId, filtered.changed, {
        replaceStatementKeys: statementKeysOf(filtered.changed),
      });
      statementsMerged = merged.statements.statementCount;
      row.lines_inserted = merged.statements.linesInserted;
      row.lines_restated = merged.statements.linesRestated;
      row.lines_skipped_duplicate = merged.statements.linesSkippedDuplicate;
      row.lines_skipped_installment_overlap = merged.statements.linesSkippedInstallmentOverlap;
      row.purchase_upserts = merged.ledger.purchaseUpserts;
      row.payment_upserts = merged.ledger.paymentUpserts;
      const kr = merged.keep_rows;
      if (kr.folded.length + kr.copied + kr.removed_without_pair.length + kr.copies_folded.length + kr.fold_conflicts.length > 0) {
        report.push(
          `# account ${accountId}: ${kr.restated.length} line(s) restated, ${kr.folded.length} folded into a kept line, ` +
            `${kr.copied} copied a kept twin's category, ${kr.removed_without_pair.length} removed without a pair (unpaired ${kr.unpaired.length})`
        );
      }
      row.removed_without_pair = kr.removed_without_pair;
      row.unverified_lines = kr.unverified_lines;
      for (const u of kr.unverified_lines) {
        report.push(`# account ${accountId}: imported unverified — ${u.statement} (${u.currency.toUpperCase()} ${u.billing_month}): ${u.reason}`);
      }
      for (const r of kr.removed_without_pair) report.push(`#   ${removedCardLineReport(r)}`);
      for (const c of kr.copies_folded) report.push(`#   ${copiesFoldedReport(c)}`);
      for (const c of kr.fold_conflicts) report.push(`#   ${foldConflictReport(c)}`);
      report.push(
        `Account ${accountId}: ${row.purchase_upserts} purchases, ${row.payment_upserts} payments, statements ${merged.statements.statementCount} ` +
          `(${row.lines_inserted} lines inserted, ${row.lines_restated} restated), categories restored ${merged.statements.categoriesRestored}, gap-fill ${merged.ledger.gapFilled}.`
      );
    } else {
      const chains = groupInstallmentLoanChains(filtered.changed);
      row.purchase_upserts = chains.size;
      for (const chain of chains.values()) {
        row.payment_upserts += new Set(chain.rows.map((r) => `${r.statement.document}\t${r.statement.close}`)).size;
      }
      const lineCount = filtered.changed.reduce((n, st) => n + st.lines.length, 0);
      report.push(`[dry-run] account ${accountId}: ~${row.purchase_upserts} purchases, ~${row.payment_upserts} payments, ${lineCount} line(s) to import`);
    }
    if (write) reportStandingUnverified(accountId, accountStatements, row, report);
    runLog.push(
      buildCcStatementImportAccountLog(accountId, row.label, accountStatements, {
        statements_merged: statementsMerged,
        lines_inserted: row.lines_inserted,
        lines_restated: row.lines_restated,
        lines_skipped_duplicate: row.lines_skipped_duplicate,
        lines_skipped_installment_overlap: row.lines_skipped_installment_overlap,
        purchase_upserts: row.purchase_upserts,
        payment_upserts: row.payment_upserts,
      })
    );
    accounts.push(row);
  }
  if (runLog.length > 0 && write) logCcStatementImportRun({ dry_run: false, accounts: runLog });
  return { applied: write, accounts, report, problems };
}

/**
 * Gives a verification to each statement on file that has none (one imported before verifications
 * were stored, or one whose import wrote nothing), and to each recorded as printing no total that the
 * gate verifies now: the gate reads it as it would on import, without refusing. One still unverified is then
 * judged by its lines on file, which a person may have completed since, and the successor check runs over the
 * whole card.
 */
export function verifyStatementsOnFile(accountId: number, statements: readonly CardCanonicalStatement[]): void {
  const onFile = new Map<CardCanonicalStatement, number>();
  for (const statement of statements) {
    if (statement.lines.length === 0 || isListingSourceKind(ccStatementSourceKindOf(statement.document))) continue;
    const id = resolveCcStatementHeader(accountId, statement, statement.lines).statementId;
    if (id != null) onFile.set(statement, id);
  }
  const ids = [...new Set(onFile.values())];
  const missing = statementsWithoutVerification(ids);
  const withoutTotal = statementsWithNoPrintedTotal(ids);
  const toRead = [...onFile].filter(([, id]) => missing.has(id) || withoutTotal.has(id)).map(([statement]) => statement);
  if (toRead.length > 0) {
    const read = [...reconcileImportStatements(accountId, toRead, { replaceStatementKeys: statementKeysOf(toRead) })];
    const entries = read.filter(({ statement, result }) => result.verified_by != null || missing.has(requireStatementId(onFile, statement)));
    recordStatementVerifications(entries, (statement) => requireStatementId(onFile, statement));
    for (const entry of read) noteIncompleteReading(requireStatementId(onFile, entry.statement), entry);
  }
  const unverified = unverifiedByItsFigures(ids);
  const toJudge = new Map([...onFile].filter(([, id]) => unverified.has(id)));
  if (toJudge.size > 0) {
    for (const { statement, result } of reconcileImportStatements(accountId, [...toJudge.keys()], { onFile: toJudge })) {
      recordLinesOnFile(requireStatementId(toJudge, statement), result);
    }
  }
  settleStatementChains(accountId, new Set());
}

function requireStatementId(onFile: ReadonlyMap<CardCanonicalStatement, number>, statement: CardCanonicalStatement): number {
  const id = onFile.get(statement);
  if (id == null) throw new Error(`card statement verification: ${statement.document} (${statement.currency}) is not on file`);
  return id;
}

/** The card's statements that stand unverified, into its row and the report. */
function reportStandingUnverified(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  row: CardStatementsApplyDetails["accounts"][number],
  report: string[]
): void {
  verifyStatementsOnFile(accountId, statements);
  const standing = standingUnverifiedStatements(accountId);
  const accepted = unverifiedStatementsOf(accountId).filter(isAccepted).length;
  if (accepted > 0) report.push(`# account ${accountId}: ${accepted} statement(s) on file unverified, accepted by the owner as they stand`);
  if (standing.length > 0) row.unverified_standing = standing;
  for (const u of standing) {
    report.push(`# account ${accountId}: statement on file unverified — ${u.statement} (${u.currency.toUpperCase()} ${u.billing_month}): ${u.reason}`);
  }
}
