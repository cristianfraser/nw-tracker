import {
  parseDdMmYyToIso,
  type CardCanonicalStatement,
  type CardLineRemovedWithoutPair,
  type CardStatementHeld,
  type CardStatementUnverifiedLines,
  type CardStatementsApplyDetails,
} from "nw-tracker-contracts";
import type { CcIssuerSlug } from "./ccIssuers.js";
import { groupInstallmentLoanChains, statementKeysOf } from "./ccInstallmentLedgerMerge.js";
import { cardAccountsForStatements, cardLast4OfStatement } from "./cards/documentAccount.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { cardAccountsOfOneCard, placeNewPlastics, unplaceablePlastics } from "./cards/newPlastics.js";
import { replaceStatementLines } from "./cards/lineWrites.js";
import { removedCardLineReport } from "./cards/removedCardLines.js";
import { copiesFoldedReport, foldConflictReport } from "./cards/foldedCardLines.js";
import { runPendingExpenseLinkSync, withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { filterUnchangedStatements } from "./ccStatementFingerprint.js";
import { buildCcStatementImportAccountLog, logCcStatementImportRun, type CcStatementImportAccountLog } from "./ccStatementImportLog.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { documentLateOn } from "./documentLateDays.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";
import { reconcileImportStatements } from "./ccStatementImportReconcile.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "./ccStatementSourceKind.js";
import { resolveCcStatementHeader } from "./ccStatementsImport.js";
import { recordStatementVerifications, settleStatementChains, standingUnverifiedStatements, statementsWithNoPrintedTotal, statementsWithoutVerification } from "./cards/statementVerification.js";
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
 */
export function importCardStatements(statements: readonly CardCanonicalStatement[]): CardStatementsApplyDetails {
  const attempt = (part: readonly CardCanonicalStatement[]) =>
    inSavepoint(() => {
      const details = applyCanonicalCardStatements(part, { dryRun: false, corpus: statements });
      if (details.problems.length === 0) runPendingExpenseLinkSync();
      return details;
    });
  const first = attempt(statements);
  const result = "value" in first && first.value.problems.length === 0 ? first.value : importInParts(statements, attempt);
  // A card that may have been replaced matters while it still shows a debt the newer one may hold.
  const split = cardAccountsOfOneCard(statements).filter((c) => c.proven || !cardStoppedBilling(c.older_account_id));
  return split.length > 0 ? { ...result, split_cards: split } : result;
}

type Attempt = (part: readonly CardCanonicalStatement[]) => { value: CardStatementsApplyDetails } | { reason: string };

function importInParts(statements: readonly CardCanonicalStatement[], attempt: Attempt): CardStatementsApplyDetails {
  const done: CardStatementsApplyDetails[] = [];
  const held: CardStatementHeld[] = [];
  const closeOf = (s: CardCanonicalStatement): string => {
    const iso = parseDdMmYyToIso(s.close);
    if (!iso) throw new Error(`card statement ${s.document}: close «${s.close}» is not a date`);
    return iso;
  };
  const hold = (s: CardCanonicalStatement, why: CardStatementHeld["why"], reason: string) =>
    held.push({
      document: s.document,
      card_last4: cardLast4OfStatement(s),
      currency: s.currency,
      close: closeOf(s),
      why,
      notify: why === "refused" || documentLateOn("cc_statement", closeOf(s).slice(0, 7)) <= chileCalendarTodayYmd(),
      reason,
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
    const tried = attempt(part);
    if ("value" in tried && tried.value.problems.length === 0) {
      done.push(tried.value);
      return;
    }
    if (part.length === 1) {
      hold(part[0]!, "refused", "value" in tried ? tried.value.problems.join("\n") : tried.reason);
      return;
    }
    const units = closes.length > 1 ? closes : part.map((s) => [s]);
    const half = Math.ceil(units.length / 2);
    importClosesOf(units.slice(0, half));
    importClosesOf(units.slice(half));
  };
  importClosesOf([...byClose].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group));

  const report = done.flatMap((d) => d.report);
  for (const h of held) report.push(`# held (${h.why}) — ${h.document} (${h.currency.toUpperCase()} ${h.close.slice(0, 7)}): ${h.reason}`);
  return { applied: done.some((d) => d.applied), accounts: mergedAccounts(done), report, problems: [], ...(held.length > 0 ? { held } : {}) };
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

/** Runs a write that can be refused: refused, all of it goes back and the reason is returned. */
function inSavepoint<T>(write: () => T): { value: T } | { reason: string } {
  try {
    return { value: db.transaction(write)() };
  } catch (e) {
    forgetRolledBackSavepoint();
    return { reason: e instanceof Error ? e.message : String(e) };
  }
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
 * gate verifies now: the gate reads it as it would on import, without refusing, and the successor
 * check then runs over the whole card.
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
    const entries = [...reconcileImportStatements(accountId, toRead, { replaceStatementKeys: statementKeysOf(toRead) })].filter(
      ({ statement, result }) => result.verified_by != null || missing.has(onFile.get(statement) ?? -1)
    );
    recordStatementVerifications(entries, (statement) => {
      const id = onFile.get(statement);
      if (id == null) throw new Error(`card statement verification: ${statement.document} (${statement.currency}) is not on file`);
      return id;
    });
  }
  settleStatementChains(accountId, new Set());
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
  if (standing.length > 0) row.unverified_standing = standing;
  for (const u of standing) {
    report.push(`# account ${accountId}: statement on file unverified — ${u.statement} (${u.currency.toUpperCase()} ${u.billing_month}): ${u.reason}`);
  }
}
