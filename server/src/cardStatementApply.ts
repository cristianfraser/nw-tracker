import {
  unpaddedCardLineDate,
  type CardCanonicalStatement,
  type CardStatementApplyDetails,
  type CardStatementCurrency,
  type CardStatementOutcome,
  type CardIssuerStatementPayload,
} from "nw-tracker-contracts";
import { diffStatementAgainstLedger } from "./cardStatementCrossCheck.js";
import { removedCardLineReport } from "./cards/removedCardLines.js";
import { filterUnchangedStatements } from "./ccStatementFingerprint.js";
import { padCcStatementDate, statementSourceOwnerForClose } from "./ccStatementJsonSource.js";
import { cardAccountForIssuerNumber, learnCardContract } from "./cards/documentAccount.js";
import { cardPrimaryStatementCurrency, requireCardCurrency } from "./cards/cardCurrencies.js";
import {
  assertNoCardRoutingConflict,
  buildSantanderStatement,
  fillStatementNextPeriodTo,
  inheritedStatementCtx,
  statementNextPeriodTo,
  secondaryStatementIsStaleEcho,
  writeSantanderStatements,
} from "./santanderStatementImport.js";

/**
 * A `card.statement` (one facturación) → the ledger, «JSON leads, PDF import guarded»:
 *
 * - a (close, currency) a PDF already holds is never rewritten — that side gets the cross-check
 *   (its lines against the PDF's: the report that has already caught real PDF data loss), and the
 *   announced next close fills the PDF statement when its format predates the printed line;
 * - anything else is a write candidate, written with `apply` through the same merge pipeline as a
 *   PDF, every currency together (a traspaso month links its two legs in one transaction), then
 *   verified against itself — a write that does not reconcile throws;
 * - a side outside the card's main statement whose every line already sits on an earlier statement
 *   is the dateless international endpoint re-serving an old cycle, and is not written;
 * - a plastic the card registry routes elsewhere than the issuer's account is a problem, never a
 *   side to take.
 *
 * Every side is reported line by line, as the feeder prints it. A side is in any currency the
 * card's issuer declares (`requireCardCurrency`); the side in the issuer's primary currency is the
 * card's main statement (Santander's «nacional»), which states the header and the next close.
 */

/** A statement side, its currency one the card's issuer bills in. */
type HandledStatement = CardStatementCurrency;

type Review = {
  statement: HandledStatement;
  outcome: CardStatementOutcome;
  owner: "pdf" | "json" | null;
  report: string[];
  write?: CardCanonicalStatement;
};

function unexplainedDifferences(d: ReturnType<typeof diffStatementAgainstLedger>): number {
  return d.only_in_json.length - d.expected_only_in_json + d.only_in_db.length;
}

function reviewStatement(accountId: number, statementDate: string, payload: CardIssuerStatementPayload, statement: HandledStatement): Review {
  const report: string[] = [];
  if (statement.lines.length === 0) return { statement, outcome: "empty", owner: null, report };

  const diff = diffStatementAgainstLedger(accountId, statementDate, statement);
  report.push(`${statement.document}  [${statement.currency}]  ${statementDate}`);
  report.push(
    `  account_id ${accountId} · extracto ${payload.statement_number} · json ${diff.json_lines} lines · ` +
      `ledger ${diff.db_lines ?? "not imported"}`
  );

  const main = statement.currency === cardPrimaryStatementCurrency(accountId);
  const owner = statementSourceOwnerForClose(accountId, statementDate, statement.currency);
  let nextCloseDisagrees = false;
  const nextClose = payload.next_close ? padCcStatementDate(unpaddedCardLineDate(payload.next_close)) : null;
  // The announced next close is the same printed «próximo período» end the PDF carries; a
  // PDF-owned close gets it filled when the PDF format predates the line, and a disagreement is a
  // problem.
  if (owner === "pdf" && nextClose && main) {
    const stored = statementNextPeriodTo(accountId, statementDate, statement.currency);
    if (stored && stored !== nextClose) {
      nextCloseDisagrees = true;
      report.push(`  ✗ next close: the PDF prints ${stored}, the JSON's FechaProxFact is ${nextClose}`);
    } else if (!stored) {
      report.push(`  next close ${nextClose} (FechaProxFact) — stored on the PDF statement`);
      fillStatementNextPeriodTo(accountId, statementDate, statement.currency, nextClose);
    }
  }

  if (owner === "pdf") {
    report.push(
      `  matched ${diff.matched}${diff.matched_by_prefix > 0 ? ` (${diff.matched_by_prefix} by merchant prefix — the PDF layout glued a charge-type column onto the name)` : ""}` +
        (diff.matched_by_rendering > 0
          ? ` (${diff.matched_by_rendering} by merchant rendering — a terminal code only the JSON prints, or punctuation)`
          : "")
    );
    if (diff.only_in_json.length > 0) {
      report.push(`  only in JSON (${diff.only_in_json.length}, of which ${diff.expected_only_in_json} expected payment rows):`);
      for (const l of diff.only_in_json) report.push(`    ${l.merchant} ${l.amount} (${l.kind})`);
    }
    if (diff.only_in_db.length > 0) {
      report.push(`  only in ledger (${diff.only_in_db.length}):`);
      for (const l of diff.only_in_db) report.push(`    ${l.merchant} ${l.amount}`);
    }
    const unexplained = unexplainedDifferences(diff);
    if (unexplained === 0) {
      report.push("  ✓ PDF-owned, reconciles (only the payment row differs, as expected)");
      return { statement, outcome: nextCloseDisagrees ? "dirty" : "clean", owner, report };
    }
    report.push(`  ✗ PDF-owned, ${unexplained} unexplained line difference(s)`);
    return { statement, outcome: "dirty", owner, report };
  }

  try {
    assertNoCardRoutingConflict(accountId, payload.titular_last4);
  } catch (err) {
    report.push(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
    return { statement, outcome: "dirty", owner, report };
  }
  // The dateless international endpoint can re-serve the last billed USD cycle on dormant months;
  // a full stale echo is expected there and must not import as new lines.
  if (!main && secondaryStatementIsStaleEcho(accountId, statement.currency, statementDate, statement.lines)) {
    report.push(`  → every ${statement.currency.toUpperCase()} row already exists on an earlier statement (stale echo) — not imported`);
    return { statement, outcome: "skipped", owner, report };
  }

  const ctx = inheritedStatementCtx(accountId, statement.currency, statementDate);
  const write = buildSantanderStatement(statement.currency, statement.lines, statement, {
    accountId,
    mainCurrency: cardPrimaryStatementCurrency(accountId),
    statementDate,
    cardGroup: ctx.cardGroup,
    periodFrom: ctx.periodFrom,
    payBy: payload.pay_by ? padCcStatementDate(unpaddedCardLineDate(payload.pay_by)) : null,
    cardLast4: payload.titular_last4,
    nextClose,
  });
  report.push(
    `  → ${owner === "json" ? "JSON-owned, rewrite" : "not in ledger, write"}: ` +
      `${write.lines.length} line(s) as ${write.lines.length > 0 ? write.document : undefined} (group ${ctx.cardGroup}, period ${ctx.periodFrom} → ${statementDate})`
  );
  return { statement, outcome: "pending", owner, report, write };
}

export function applyCardStatement(payload: CardIssuerStatementPayload): CardStatementApplyDetails {
  if (payload.titular_last4) learnCardContract(payload.account, payload.titular_last4);
  return applyCardStatementToAccount(cardAccountForIssuerNumber(payload.account), payload);
}

/** {@link applyCardStatement} for the card master the statement's issuer account resolved to. */
export function applyCardStatementToAccount(accountId: number, payload: CardIssuerStatementPayload): CardStatementApplyDetails {
  const statementDate = padCcStatementDate(unpaddedCardLineDate(payload.close));
  const reviews = payload.statements
    .map((s): HandledStatement => ({ ...s, currency: requireCardCurrency(s.currency, accountId, "card.statement") }))
    .map((s) => reviewStatement(accountId, statementDate, payload, s));

  let written: CardStatementApplyDetails["written"] = null;
  const pending = reviews.filter((r) => r.write != null);
  // The feeder sends the close every night until its PDF arrives: a JSON-owned close whose records
  // hash to what the last write stored is unchanged and is not rewritten. Every currency is
  // written together or not at all (a traspaso month links its two legs in one transaction).
  if (
    pending.length > 0 &&
    pending.every((r) => r.owner === "json") &&
    filterUnchangedStatements(accountId, pending.map((r) => r.write!).filter((w) => w.lines.length > 0)).changed.length === 0
  ) {
    for (const review of pending) {
      review.outcome = "clean";
      review.report[review.report.length - 1] = "  ✓ JSON-owned, unchanged since its last write — not rewritten";
      delete review.write;
    }
  }
  const toWrite = pending.filter((r) => r.write != null);
  if (toWrite.length > 0) {
    const result = writeSantanderStatements(accountId, toWrite.map((r) => r.write!));
    written = {
      currencies: result.currencies,
      lines_inserted: result.linesInserted,
      lines_restated: result.linesRestated,
      removed_without_pair: result.removedWithoutPair,
    };
    for (const review of toWrite) {
      const post = diffStatementAgainstLedger(accountId, statementDate, review.statement);
      const unexplained = unexplainedDifferences(post);
      if (unexplained !== 0) {
        throw new Error(`Post-write verification failed for ${post.file}: ${unexplained} unexplained difference(s)`);
      }
      review.outcome = "written";
      review.report.push(
        `  ✓ written (${result.linesInserted} line(s) inserted, ${result.linesRestated} restated in place, across ${result.currencies.join("+")}), post-write verification clean`
      );
      for (const line of result.foldReport) review.report.push(`  ! ${line}`);
      for (const r of result.removedWithoutPair) {
        if (r.currency === review.statement.currency) review.report.push(`  ! ${removedCardLineReport(r)}`);
      }
    }
  }
  return {
    account_id: accountId,
    statements: reviews.map((r) => ({
      currency: r.statement.currency,
      document: r.statement.document,
      outcome: r.outcome,
      owner: r.owner,
      report: r.report,
    })),
    written,
  };
}
