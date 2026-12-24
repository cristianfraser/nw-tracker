/**
 * Statements of a plastic no card account carries: which account takes them, so that no card has to
 * be set up by hand.
 *
 * A replaced plastic keeps its line of credit, and the new one's first national statement says so:
 * its period starts at the old one's last close and it restates what that close billed («monto
 * facturado a pagar, período anterior»). Plastics linked that way are one card. A plastic that
 * continues none gets an account of its own, under the first plastic of its line; a later one only
 * changes the account's name, and is found again by the statements stored under it
 * (`resolveMasterAccountIdForImportCardLast4`).
 *
 * The links are read from the statements sent, which are always the whole corpus on file.
 */
import { parseDdMmYyToIso, type CardCanonicalStatement } from "nw-tracker-contracts";
import { ccIssuerBySlug, ccIssuerForParserLayout, ccMasterImportKeyPrefix, type CcIssuer } from "../ccIssuers.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { db } from "../db.js";
import { insertImportedAccount } from "../importedAccounts.js";
import { seedLiabilitiesTree } from "../seedLiabilitiesTree.js";
import { cardLast4OfStatement } from "./documentAccount.js";

type Plastic = {
  last4: string;
  issuer: CcIssuer;
  /** Its statements in the issuer's primary currency (every facturación prints one), by close. */
  statements: { close: string; statement: CardCanonicalStatement }[];
};

export type PlacedPlastics = {
  /** The account of each new plastic that could be placed. */
  accounts: Map<string, number>;
  report: string[];
  problems: string[];
};

function isoClose(statement: CardCanonicalStatement): string {
  const iso = parseDdMmYyToIso(statement.close);
  if (!iso) throw new Error(`card statement ${statement.document}: close «${statement.close}» is not a date`);
  return iso;
}

/** The issuer a parsed statement names by its layout: Santander's layouts carry no mark of their own. */
function issuerOfStatement(statement: CardCanonicalStatement): CcIssuer {
  return ccIssuerForParserLayout(statement.lines[0]?.document.section) ?? ccIssuerBySlug("santander")!;
}

function plasticsOf(statements: readonly CardCanonicalStatement[]): Map<string, Plastic> {
  const plastics = new Map<string, Plastic>();
  for (const statement of statements) {
    const last4 = cardLast4OfStatement(statement);
    if (!last4) continue;
    const issuer = issuerOfStatement(statement);
    const plastic = plastics.get(last4) ?? { last4, issuer, statements: [] };
    if (plastic.issuer.slug !== issuer.slug) {
      throw new Error(`card ·${last4} has statements of two issuers (${plastic.issuer.slug}, ${issuer.slug})`);
    }
    if (statement.currency === issuer.statement_currencies.primary) plastic.statements.push({ close: isoClose(statement), statement });
    plastics.set(last4, plastic);
  }
  for (const p of plastics.values()) p.statements.sort((a, b) => a.close.localeCompare(b.close));
  return plastics;
}

/** The plastic `next` replaced, by what its first statement restates; null when it continues none. */
function replacedPlastic(next: Plastic, plastics: Iterable<Plastic>): Plastic | null {
  const first = next.statements[0]?.statement;
  const from = parseDdMmYyToIso(first?.period_from ?? "");
  const billed = first?.header.monto_facturado_anterior;
  if (!first || !from || billed == null) return null;
  const sameProduct = (p: Plastic) =>
    first.card_product != null && p.statements.at(-1)!.statement.card_product === first.card_product;
  let candidates = [...plastics].filter((p) => {
    const last = p.statements.at(-1);
    return p !== next && p.issuer.slug === next.issuer.slug && last?.close === from && last.statement.header.monto_facturado === billed;
  });
  // Nothing billed fits any idle card, and two cards can bill the same: then the product decides.
  if (billed === 0 || candidates.length > 1) candidates = candidates.filter(sameProduct);
  if (candidates.length > 1) {
    throw new Error(
      `card ·${next.last4}: its first statement continues ${candidates.length} cards alike (${candidates.map((p) => `·${p.last4}`).join(", ")})`
    );
  }
  return candidates[0] ?? null;
}

/** The plastics of one card, oldest first. */
function linesOfCredit(plastics: Map<string, Plastic>): Plastic[][] {
  const byAge = [...plastics.values()]
    .filter((p) => p.statements.length > 0)
    .sort((a, b) => a.statements[0]!.close.localeCompare(b.statements[0]!.close) || a.last4.localeCompare(b.last4));
  const lineOf = new Map<Plastic, Plastic[]>();
  for (const plastic of byAge) {
    // The one it replaced closed before this one's first statement, so it is in a line already.
    const replaced = replacedPlastic(plastic, byAge);
    const line = replaced ? lineOf.get(replaced)! : [];
    if (replaced && line.at(-1) !== replaced) {
      throw new Error(`card ·${replaced.last4} is continued by two cards (·${line.at(-1)!.last4}, ·${plastic.last4})`);
    }
    line.push(plastic);
    lineOf.set(plastic, line);
  }
  return [...new Set(lineOf.values())];
}

const cardName = (issuer: CcIssuer, last4: string) => `${issuer.display_brand} ·${last4}`;

function createCardMaster(line: readonly Plastic[]): number {
  const { issuer, last4 } = line[0]!;
  const id = insertImportedAccount({
    assetGroupSlug: "credit_cards__credit_card",
    name: cardName(issuer, line.at(-1)!.last4),
    importKey: `${ccMasterImportKeyPrefix(issuer.slug)}${last4}`,
  });
  // The cycle names the open buckets and need not be the bank's close day (`cards/config.ts`).
  db.prepare(
    `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
     VALUES (?, 21, 20, ?, ?)`
  ).run(id, last4, issuer.slug);
  return id;
}

/** An account still named after an earlier plastic takes the newest one's name; a name given by hand stays. */
function nameAfterNewest(accountId: number, line: readonly Plastic[]): void {
  const newest = line.at(-1)!;
  const rename = db.prepare(`UPDATE accounts SET name = ? WHERE id = ? AND name = ?`);
  for (const p of line.slice(0, -1)) rename.run(cardName(p.issuer, newest.last4), accountId, cardName(p.issuer, p.last4));
}

/**
 * Places the plastics of `unknownLast4`, creating the accounts none has yet; with a problem it
 * creates nothing. Call it in the import's transaction: a statement refused later takes its account
 * with it.
 */
export function placeNewPlastics(statements: readonly CardCanonicalStatement[], unknownLast4: readonly string[]): PlacedPlastics {
  const placed: PlacedPlastics = { accounts: new Map(), report: [], problems: [] };
  if (unknownLast4.length === 0) return placed;
  const plastics = plasticsOf(statements);
  const unknown = new Set(unknownLast4);
  for (const last4 of unknownLast4) {
    const plastic = plastics.get(last4)!;
    if (plastic.statements.length === 0) {
      placed.problems.push(
        `card ·${last4} is new and has no ${plastic.issuer.statement_currencies.primary.toUpperCase()} statement on file, which says which card it is`
      );
    }
  }
  const lines = linesOfCredit(plastics)
    .filter((line) => line.some((p) => unknown.has(p.last4)))
    .map((line) => ({
      line,
      shown: line.map((p) => `·${p.last4}`).join(" → "),
      accounts: [...new Set(line.filter((p) => !unknown.has(p.last4)).map((p) => resolveMasterAccountIdForImportCardLast4(p.last4)!))],
    }));
  for (const { shown, accounts } of lines) {
    if (accounts.length > 1) placed.problems.push(`cards ${shown} are one line of credit and ${accounts.length} accounts (${accounts.join(", ")})`);
  }
  if (placed.problems.length > 0) return placed;

  for (const { line, shown, accounts } of lines) {
    const accountId = accounts[0] ?? createCardMaster(line);
    placed.report.push(`# account ${accountId}${accounts.length === 0 ? " created" : ""}: ${line[0]!.issuer.display_brand} ${shown}`);
    if (accounts.length > 0) nameAfterNewest(accountId, line);
    for (const p of line) if (unknown.has(p.last4)) placed.accounts.set(p.last4, accountId);
  }
  if (lines.some((l) => l.accounts.length === 0)) seedLiabilitiesTree();
  return placed;
}
