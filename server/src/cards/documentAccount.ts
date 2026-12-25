/**
 * The one resolver for card documents (docs/untangle-plan.md F13): which card master a document
 * belongs to. A document names its card one of two ways —
 *
 * - as its issuer does (`{ issuer, number }`: the feed listing, the statement JSON, the issuer's
 *   balances): Santander by its account (contract) number, which `card_contracts` maps to the
 *   master; BCI, whose site shows no contract number, by the plastic's last4 itself;
 * - by the plastic's last4 (a parsed statement's `card_last4`, else the last4 in its file name).
 *
 * A last4 goes through the card registry's consolidation redirects (`cfraser/cc-cards.json`) to the
 * master whose `credit_card_account_config.card_last4` it is, else the one with statements of it.
 * A contract is learned from the bank ({@link learnCardContract}), the first time a document states
 * it beside its plastic.
 * Import-time only — never a request path. An unmapped number is a data problem to fix, never a
 * card to skip; the statements of a last4 no master carries say which card it is
 * (`cards/newPlastics.ts`).
 */
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { ccIssuerBySlug, type CcIssuer, type CcIssuerSlug } from "../ccIssuers.js";
import { ccIssuerSlugForMasterAccount } from "../ccIssuerForAccount.js";
import { listCreditCardMasterAccountIdsForIssuer } from "../creditCardTree.js";
import { db } from "../db.js";
import { IngestRefusal } from "../ingestReceiver.js";

const selContract = db.prepare(`SELECT account_id FROM card_contracts WHERE issuer = ? AND contract_number = ?`);
const insContract = db.prepare(`INSERT INTO card_contracts (issuer, contract_number, account_id, card_last4) VALUES (?, ?, ?, ?)`);

function contractAccountId(issuer: string, contractNumber: string): number | null {
  return (selContract.get(issuer, contractNumber) as { account_id: number } | undefined)?.account_id ?? null;
}

/** The master whose plastic is `last4`. No card carries it yet: a refusal the feeder may wait on. Another issuer's does: throws. */
function masterOfIssuerPlastic(issuer: CcIssuer, last4: string, number: string): number {
  const accountId = resolveMasterAccountIdForImportCardLast4(last4);
  if (!accountId) {
    throw new IngestRefusal(
      "undeclared_account",
      `No credit-card master account carries the plastic ·${last4} (${issuer.display_brand} account ${number}): its statement creates it, so import that first.`
    );
  }
  assertMasterIssuer(issuer, accountId, number);
  return accountId;
}

function assertMasterIssuer(issuer: CcIssuer, accountId: number, number: string): void {
  const masterIssuer = ccIssuerSlugForMasterAccount(accountId);
  if (masterIssuer !== issuer.slug) {
    throw new Error(`${issuer.display_brand} account ${number} routes to card master ${accountId}, whose issuer is ${masterIssuer}`);
  }
}

/**
 * Stores which card a contract is of, from a document that states the contract and its plastic
 * together. A contract already stored keeps its card: the reader of the document compares the two
 * and reports a plastic that belongs to another one. A plastic no card carries throws. Nothing to
 * learn from an issuer that names its cards by the plastic. Call it in the import's transaction.
 */
export function learnCardContract(account: { issuer: string; number: string }, plasticLast4: string): void {
  const issuer = ccIssuerBySlug(account.issuer);
  if (issuer?.listing_feed?.names_card_by !== "contract_number") return;
  if (contractAccountId(issuer.slug, account.number) != null) return;
  insContract.run(issuer.slug, account.number, masterOfIssuerPlastic(issuer, plasticLast4, account.number), plasticLast4);
}

/**
 * The card master a document naming the card as its issuer does belongs to. How the issuer names
 * it is its `listing_feed.names_card_by` (`CC_ISSUERS`): Santander by its contract number, BCI by
 * the plastic's last4. Either way the master found must carry that issuer
 * (`credit_card_account_config.issuer`) — a last4 another issuer's card carries is a data problem,
 * never a card to write to.
 */
export function cardAccountForIssuerNumber(account: { issuer: string; number: string }): number {
  const issuer = ccIssuerBySlug(account.issuer);
  const namesCardBy = issuer?.listing_feed?.names_card_by;
  if (!issuer || !namesCardBy) {
    throw new Error(`No card-account mapping for issuer "${account.issuer}" (account ${account.number})`);
  }
  if (namesCardBy === "contract_number") {
    const accountId = contractAccountId(issuer.slug, account.number);
    if (accountId == null) {
      throw new IngestRefusal(
        "undeclared_account",
        `${issuer.display_brand} account ${account.number} is on no card yet (card_contracts), and this document does not state its plastic: ` +
          `the bank's product summary and its statements do.`
      );
    }
    assertMasterIssuer(issuer, accountId, account.number);
    return accountId;
  }
  if (!/^\d{4}$/.test(account.number)) {
    throw new Error(`${issuer.display_brand} names its card by the plastic's last4, not «${account.number}»`);
  }
  return masterOfIssuerPlastic(issuer, account.number, account.number);
}

/** The plastic a statement names: its `card_last4`, else the last4 in its file name (`… tarjeta <last4>.pdf`). */
export function cardLast4OfStatement(statement: Pick<CardCanonicalStatement, "card_last4" | "document">): string {
  const l4 = String(statement.card_last4 ?? "").trim();
  if (l4) return l4;
  return /(\d{4})\.pdf/i.exec(statement.document)?.[1] ?? "";
}

/** The card master a statement belongs to (null: no master carries its plastic). */
export function cardAccountForStatement(statement: Pick<CardCanonicalStatement, "card_last4" | "document">): number | null {
  return resolveMasterAccountIdForImportCardLast4(cardLast4OfStatement(statement));
}

export type CardStatementAccounts = {
  /** Masters that take at least one statement, ascending. */
  accountIds: number[];
  /** Statements per master. */
  byAccount: Map<number, CardCanonicalStatement[]>;
  /** Plastics no master carries. */
  unknownLast4: string[];
  /** Lines on statements that name no plastic at all. */
  linesWithoutCard: number;
  /** Lines on statements whose plastic no master carries. */
  linesUnknownCard: number;
};

/**
 * Statements routed to their masters. `accountId` restricts to one master (and names it even when
 * none of the statements is its), `issuer` to the masters of one issuer (maintenance runs);
 * `placed` names the accounts of plastics with no statement stored yet (`cards/newPlastics.ts`).
 */
export function cardAccountsForStatements(
  statements: readonly CardCanonicalStatement[],
  opts?: { accountId?: number; issuer?: CcIssuerSlug; placed?: ReadonlyMap<string, number> }
): CardStatementAccounts {
  const byAccount = new Map<number, CardCanonicalStatement[]>();
  const unknown = new Set<string>();
  let linesWithoutCard = 0;
  let linesUnknownCard = 0;
  for (const st of statements) {
    const l4 = cardLast4OfStatement(st);
    if (!l4) {
      linesWithoutCard += st.lines.length;
      continue;
    }
    const accountId = resolveMasterAccountIdForImportCardLast4(l4) ?? opts?.placed?.get(l4);
    if (accountId == null) {
      unknown.add(l4);
      linesUnknownCard += st.lines.length;
      continue;
    }
    const list = byAccount.get(accountId) ?? [];
    list.push(st);
    byAccount.set(accountId, list);
  }
  let accountIds = [...byAccount.keys()].sort((a, b) => a - b);
  if (opts?.issuer) {
    const allowed = new Set(listCreditCardMasterAccountIdsForIssuer(opts.issuer));
    accountIds = accountIds.filter((id) => allowed.has(id));
  }
  if (opts?.accountId != null && Number.isFinite(opts.accountId) && opts.accountId > 0) {
    accountIds = accountIds.filter((id) => id === opts.accountId);
    if (accountIds.length === 0) accountIds = [opts.accountId];
  }
  return { accountIds, byAccount, unknownLast4: [...unknown].sort(), linesWithoutCard, linesUnknownCard };
}
