/**
 * Statements of a plastic no card account carries: which account takes them, so that no card has to
 * be set up by hand.
 *
 * A replaced plastic keeps its line of credit, and the new one's first national statement says so:
 * its period starts at the old one's last close and it restates what that close billed («monto
 * facturado a pagar, período anterior»). When the statements between the two are not on file, a later
 * statement can still say so: it prints the old plastic's movements under its number, in a section of the
 * new one's statement, or purchases in cuotas the old plastic was billing go on, with later cuotas, on
 * the new one: two of them at least, since one purchase can be split evenly between two cards. Plastics linked any of these ways are one card. A plastic that
 * continues none gets an account of its own, under the first plastic of its line; a later one only
 * changes the account's name, and is found again by the statements stored under it
 * (`resolveMasterAccountIdForImportCardLast4`).
 *
 * The links are read from the statements sent, which are always the whole corpus on file. With a gap
 * between two plastics and nothing printed across it nothing says they are one card, so they are two accounts;
 * {@link cardAccountsOfOneCard} names the pairs that are, or may be, one.
 */
import { parseDdMmYyToIso, type CardAccountsOfOneCard, type CardCanonicalStatement } from "nw-tracker-contracts";
import { ccIssuerBySlug, ccIssuerForParserLayout, ccMasterImportKeyPrefix, type CcIssuer } from "../ccIssuers.js";
import { associatedCardLast4sForMaster, resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { db } from "../db.js";
import { keepingDefaultAccountColor } from "../defaultColors.js";
import { insertImportedAccount } from "../importedAccounts.js";
import { seedLiabilitiesTree } from "../seedLiabilitiesTree.js";
import { merchantStemForInstallmentDedupe } from "../ccInstallmentLineDedupe.js";
import { installmentContractAmount, statementLineRefs } from "../ccInstallmentLedgerMerge.js";
import { JOIN_PROVEN_CARDS_UNASKED, saidToBeTwoCards } from "./cardReplacements.js";
import { cardAccountsForStatements, cardLast4OfStatement } from "./documentAccount.js";

type Plastic = {
  last4: string;
  issuer: CcIssuer;
  /** Its statements in the issuer's primary currency (every facturación prints one), by close. */
  statements: { close: string; statement: CardCanonicalStatement }[];
  /** The other plastics whose movements its statements print, in any currency: replaced ones, and the additional cards'. */
  prints: Set<string>;
};

/** Why a new plastic gets no account. */
export type UnplacedPlastic = { last4: string; why: "waits" | "refused"; reason: string };

export type PlacedPlastics = {
  /** The account of each new plastic that could be placed. */
  accounts: Map<string, number>;
  report: string[];
  unplaced: UnplacedPlastic[];
};

function isoClose(statement: CardCanonicalStatement): string {
  const iso = parseDdMmYyToIso(statement.close);
  if (!iso) throw new Error(`card statement ${statement.document}: close «${statement.close}» is not a date`);
  return iso;
}

/** The issuer a parsed statement names by its layout: Santander's layouts carry no mark of their own. */
export function issuerOfStatement(statement: CardCanonicalStatement): CcIssuer {
  return ccIssuerForParserLayout(statement.lines[0]?.document.section) ?? ccIssuerBySlug("santander")!;
}

function plasticsOf(statements: readonly CardCanonicalStatement[]): Map<string, Plastic> {
  const plastics = new Map<string, Plastic>();
  for (const statement of statements) {
    const last4 = cardLast4OfStatement(statement);
    if (!last4) continue;
    const issuer = issuerOfStatement(statement);
    const plastic = plastics.get(last4) ?? { last4, issuer, statements: [], prints: new Set<string>() };
    if (plastic.issuer.slug !== issuer.slug) {
      throw new Error(`card ·${last4} has statements of two issuers (${plastic.issuer.slug}, ${issuer.slug})`);
    }
    if (statement.currency === issuer.statement_currencies.primary) plastic.statements.push({ close: isoClose(statement), statement });
    for (const line of statement.lines) if (line.origin_card_last4 && line.origin_card_last4 !== last4) plastic.prints.add(line.origin_card_last4);
    plastics.set(last4, plastic);
  }
  for (const p of plastics.values()) p.statements.sort((a, b) => a.close.localeCompare(b.close));
  return plastics;
}

/** The purchases in cuotas a plastic billed, by what identifies them, with the first and last cuota billed. */
function cuotaPurchases(plastic: Plastic): Map<string, { first: number; last: number }> {
  const out = new Map<string, { first: number; last: number }>();
  for (const ref of statementLineRefs(plastic.statements.map((s) => s.statement))) {
    const { transaction_date, merchant, description, installment } = ref.line;
    const number = installment?.number;
    const merchantStem = merchantStemForInstallmentDedupe(merchant) || merchantStemForInstallmentDedupe(description);
    const amount = installmentContractAmount(ref);
    if (!installment?.count || !number || !transaction_date || !merchantStem || amount <= 0) continue;
    const key = [transaction_date, amount, installment.count, merchantStem.toUpperCase()].join("\t");
    const had = out.get(key);
    out.set(key, had ? { first: Math.min(had.first, number), last: Math.max(had.last, number) } : { first: number, last: number });
  }
  return out;
}

/** Cuota purchases that must go on from one plastic to another to say they are one card. */
const CUOTA_PURCHASES_THAT_LINK = 2;

/** The plastics that ended before `next` began and whose cuota purchases go on, with later cuotas, on it. */
function plasticsWhoseCuotasGoOnIn(next: Plastic, from: string, plastics: Iterable<Plastic>): Plastic[] {
  const goingOn = cuotaPurchases(next);
  if (goingOn.size === 0) return [];
  return [...plastics].filter((p) => {
    const last = p.statements.at(-1);
    if (p === next || p.issuer.slug !== next.issuer.slug || !last || last.close >= from) return false;
    const continued = [...cuotaPurchases(p)].filter(([key, before]) => {
      const after = goingOn.get(key);
      return after != null && after.first > before.last;
    });
    return continued.length >= CUOTA_PURCHASES_THAT_LINK;
  });
}

/** A plastic whose statements contradict each other about the card it continues. */
class PlasticLinkError extends Error {}

/** `certain`: a figure no other card would print says so; false when all that fits is that both billed nothing. */
type Replaced = { plastic: Plastic; certain: boolean };

/**
 * The plastic `next` replaced: by what its first statement restates, else by the replaced plastics its
 * statements print, else by its cuotas; null when nothing says it continues one.
 */
function replacedPlastic(next: Plastic, plastics: readonly Plastic[], lineOf: ReadonlyMap<Plastic, Plastic[]>): Replaced | null {
  const first = next.statements[0]?.statement;
  const from = parseDdMmYyToIso(first?.period_from ?? "");
  const billed = first?.header.monto_facturado_anterior;
  if (!first || !from) return null;
  const sameProduct = (p: Plastic) =>
    first.card_product != null && p.statements.at(-1)!.statement.card_product === first.card_product;
  let candidates = plastics.filter((p) => {
    const last = p.statements.at(-1);
    return p !== next && p.issuer.slug === next.issuer.slug && billed != null && last?.close === from && last.statement.header.monto_facturado === billed;
  });
  // Nothing billed fits any idle card, and two cards can bill the same: then the product decides.
  if (billed === 0 || candidates.length > 1) candidates = candidates.filter(sameProduct);
  const byBill = candidates.length > 0;
  // An older plastic of a card stands for the last one of it that ended before `next` began.
  const lastOfCard = (p: Plastic) => {
    const last = lineOf.get(p)?.at(-1);
    return last && last.statements.at(-1)!.close <= from ? last : p;
  };
  // An additional card is printed too, and has no statement of its own.
  const printed = [
    ...new Set(
      plastics
        .filter((p) => p !== next && p.issuer.slug === next.issuer.slug && next.prints.has(p.last4) && p.statements.at(-1)!.close <= from)
        .map(lastOfCard)
    ),
  ];
  if (candidates.length === 0) candidates = printed;
  else if (printed.length > 0) {
    const both = candidates.filter((p) => printed.includes(p));
    if (both.length === 0) {
      throw new PlasticLinkError(
        `card ·${next.last4}: its first statement continues ${candidates.map((p) => `·${p.last4}`).join(", ")} and its statements print the movements of ${printed.map((p) => `·${p.last4}`).join(", ")}`
      );
    }
    candidates = both;
  }
  // A long purchase was billed by several plastics of one card: it goes on from the last of them.
  if (candidates.length === 0) candidates = [...new Set(plasticsWhoseCuotasGoOnIn(next, from, plastics).map(lastOfCard))];
  if (candidates.length > 1) {
    throw new PlasticLinkError(
      `card ·${next.last4}: its first statement continues ${candidates.length} cards alike (${candidates.map((p) => `·${p.last4}`).join(", ")})`
    );
  }
  const plastic = candidates[0];
  return plastic ? { plastic, certain: billed !== 0 || !byBill || printed.includes(plastic) } : null;
}

/** The plastics of one card, oldest first; one whose link contradicts another's starts a line of its own, and says why. */
function linesOfCredit(plastics: Map<string, Plastic>): { lines: Plastic[][]; contradicted: Map<string, string>; uncertain: Set<Plastic> } {
  const contradicted = new Map<string, string>();
  /** The plastics whose link to the one before is not {@link Replaced.certain}. */
  const uncertain = new Set<Plastic>();
  const byAge = [...plastics.values()]
    .filter((p) => p.statements.length > 0)
    .sort((a, b) => a.statements[0]!.close.localeCompare(b.statements[0]!.close) || a.last4.localeCompare(b.last4));
  const lineOf = new Map<Plastic, Plastic[]>();
  for (const plastic of byAge) {
    // The one it replaced closed before this one's first statement, so it is in a line already.
    let line: Plastic[] = [];
    try {
      const replaced = replacedPlastic(plastic, byAge, lineOf);
      const continued = replaced ? lineOf.get(replaced.plastic)! : line;
      if (replaced && continued.at(-1) !== replaced.plastic) {
        throw new PlasticLinkError(`card ·${replaced.plastic.last4} is continued by two cards (·${continued.at(-1)!.last4}, ·${plastic.last4})`);
      }
      line = continued;
      if (replaced && !replaced.certain) uncertain.add(plastic);
    } catch (e) {
      if (!(e instanceof PlasticLinkError)) throw e;
      contradicted.set(plastic.last4, e.message);
    }
    line.push(plastic);
    lineOf.set(plastic, line);
  }
  return { lines: [...new Set(lineOf.values())], contradicted, uncertain };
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

/** An account made for a later plastic, when an older one of its card arrives, is known by the first, like one made for them all; an identity given by hand stays. */
function identifyByFirst(accountId: number, line: readonly Plastic[]): void {
  const first = line[0]!;
  const keyOf = (p: Plastic) => `${ccMasterImportKeyPrefix(p.issuer.slug)}${p.last4}`;
  for (const p of line.slice(1)) {
    const renamed = keepingDefaultAccountColor(db, accountId, () =>
      db
        .prepare(`UPDATE accounts SET import_key = ? WHERE id = ? AND import_key = ? AND (SELECT card_last4 FROM credit_card_account_config WHERE account_id = accounts.id) = ?`)
        .run(keyOf(first), accountId, keyOf(p), p.last4)
    );
    if (renamed.changes === 0) continue;
    db.prepare(`UPDATE accounts SET notes = import_key WHERE id = ? AND notes = ?`).run(accountId, keyOf(p)); // convention-ok: `accounts.notes` repeats the import key, and follows it unless a person wrote there
    db.prepare(`UPDATE credit_card_account_config SET card_last4 = ? WHERE account_id = ?`).run(first.last4, accountId);
  }
}

type PlacementPlan = {
  lines: { line: Plastic[]; shown: string; accounts: number[] }[];
  unplaced: UnplacedPlastic[];
};

/** Which line of credit each plastic of `unknownLast4` goes on, or why it goes on none. Writes nothing. */
function planNewPlastics(statements: readonly CardCanonicalStatement[], unknownLast4: readonly string[]): PlacementPlan {
  const plastics = plasticsOf(statements);
  const unknown = new Set(unknownLast4);
  const unplaced: UnplacedPlastic[] = [];
  for (const last4 of unknownLast4) {
    const plastic = plastics.get(last4)!;
    if (plastic.statements.length === 0) {
      unplaced.push({
        last4,
        why: "waits",
        reason: `card ·${last4} is new and has no ${plastic.issuer.statement_currencies.primary.toUpperCase()} statement on file, which says which card it is`,
      });
    }
  }
  const { lines: all, contradicted } = linesOfCredit(plastics);
  for (const [last4, reason] of contradicted) if (unknown.has(last4)) unplaced.push({ last4, why: "refused", reason });
  const planned = all
    .map((line) => line.filter((p) => !(unknown.has(p.last4) && contradicted.has(p.last4))))
    .filter((line) => line.some((p) => unknown.has(p.last4)))
    .map((line) => ({
      line,
      shown: line.map((p) => `·${p.last4}`).join(" → "),
      // A plastic of the corpus may be on no account yet without being asked for: its statements were refused.
      accounts: [
        ...new Set(line.map((p) => (unknown.has(p.last4) ? null : resolveMasterAccountIdForImportCardLast4(p.last4))).filter((id) => id != null)),
      ],
    }));
  const lines = planned.filter(({ line, shown, accounts }) => {
    if (accounts.length <= 1) return true;
    // The new plastic shows two accounts are one card: which one takes it is not the import's to choose.
    const reason = `cards ${shown} are one line of credit and ${accounts.length} accounts (${accounts.join(", ")})`;
    for (const p of line) if (unknown.has(p.last4)) unplaced.push({ last4: p.last4, why: "refused", reason });
    return false;
  });
  return { lines, unplaced };
}

/** The plastics no account carries that cannot get one, and why. */
export function unplaceablePlastics(statements: readonly CardCanonicalStatement[]): UnplacedPlastic[] {
  return planNewPlastics(statements, cardAccountsForStatements(statements).unknownLast4).unplaced;
}

/**
 * Places the plastics of `unknownLast4`, creating the accounts none has yet; when one cannot be placed it
 * creates nothing (an import that goes on without it leaves out {@link unplaceablePlastics} first). Call it in the import's transaction: an account whose statements are
 * all refused goes back with them.
 */
export function placeNewPlastics(statements: readonly CardCanonicalStatement[], unknownLast4: readonly string[]): PlacedPlastics {
  const placed: PlacedPlastics = { accounts: new Map(), report: [], unplaced: [] };
  if (unknownLast4.length === 0) return placed;
  const { lines, unplaced } = planNewPlastics(statements, unknownLast4);
  if (unplaced.length > 0) return { ...placed, unplaced };
  const unknown = new Set(unknownLast4);
  for (const { line, shown, accounts } of lines) {
    const accountId = accounts[0] ?? createCardMaster(line);
    placed.report.push(`# account ${accountId}${accounts.length === 0 ? " created" : ""}: ${line[0]!.issuer.display_brand} ${shown}`);
    if (accounts.length > 0) {
      nameAfterNewest(accountId, line);
      if (unknown.has(line[0]!.last4)) identifyByFirst(accountId, line);
    }
    for (const p of line) if (unknown.has(p.last4)) placed.accounts.set(p.last4, accountId);
  }
  if (lines.some((l) => l.accounts.length === 0)) seedLiabilitiesTree();
  return placed;
}

/**
 * The accounts of a card that has more than one; `doubt`: why the import does not join them by itself; `replaced_on`: the
 * close of the first statement of its newest plastic that another account holds the one before.
 */
export type CardWithSeveralAccounts = { shown: string; accounts: number[]; doubt: string | null; replaced_on: string };

/**
 * The cards with more than one account, by the statements sent: a statement that links their plastics came after
 * the accounts were made. A join cannot be undone and moves whole accounts, so there is a doubt, and a person
 * decides, when a person said they are two, when a link between two of them is that both billed nothing, or when an account holds a
 * plastic the statements do not put on this card.
 */
export function cardsWithSeveralAccounts(statements: readonly CardCanonicalStatement[]): CardWithSeveralAccounts[] {
  const { lines, uncertain } = linesOfCredit(plasticsOf(statements));
  return lines.flatMap((line) => {
    const placed = line.flatMap((plastic) => {
      const account = resolveMasterAccountIdForImportCardLast4(plastic.last4);
      return account == null ? [] : [{ plastic, account }];
    });
    const accounts = [...new Set(placed.map((p) => p.account))];
    if (accounts.length <= 1) return [];
    const weak = line.find((p) => uncertain.has(p));
    const refused = accounts.some((x, i) => accounts.slice(i + 1).some((y) => saidToBeTwoCards(x, y)));
    const own = new Set(line.map((p) => p.last4));
    const other = accounts.flatMap(associatedCardLast4sForMaster).find((last4) => !own.has(last4));
    const doubt = refused
      ? "a person said they are two cards"
      : weak
        ? `all that says ·${weak.last4} replaced another card is that both billed nothing`
        : other
          ? `one of them also holds ·${other}, which no statement puts on this card`
          : JOIN_PROVEN_CARDS_UNASKED
            ? null
            : "a person joins them";
    const replaced = placed.filter((p, i) => i > 0 && p.account !== placed[i - 1]!.account).at(-1)!;
    return [{ shown: line.map((p) => `·${p.last4}`).join(" → "), accounts, doubt, replaced_on: replaced.plastic.statements[0]!.close }];
  });
}

/**
 * The pairs of accounts that are one card by the statements sent (`proven`: the import did not join them), or may be: both billed nothing, or the older one's last statement bills something, the newer
 * one began later, restating a bill, and the statements between are not on file. The older account keeps
 * showing that last bill as owed, though the newer one may have carried it on.
 */
export function cardAccountsOfOneCard(statements: readonly CardCanonicalStatement[]): CardAccountsOfOneCard[] {
  const { lines, uncertain } = linesOfCredit(plasticsOf(statements));
  const out: CardAccountsOfOneCard[] = [];
  const add = (older: Plastic, newer: Plastic, proven: boolean) => {
    const a = resolveMasterAccountIdForImportCardLast4(older.last4);
    const b = resolveMasterAccountIdForImportCardLast4(newer.last4);
    if (a == null || b == null || a === b) return;
    out.push({ older_account_id: a, newer_account_id: b, older_last4: older.last4, newer_last4: newer.last4, proven });
  };
  for (const line of lines) {
    // The account of the newest plastic was not replaced, though it may hold an older one too.
    const current = resolveMasterAccountIdForImportCardLast4(line.at(-1)!.last4);
    line.slice(1).forEach((p, i) => {
      if (resolveMasterAccountIdForImportCardLast4(line[i]!.last4) !== current) add(line[i]!, p, !uncertain.has(p));
    });
  }
  for (const line of lines) {
    const older = line.at(-1)!;
    const last = older.statements.at(-1)!;
    if (!last.statement.header.monto_facturado) continue;
    const next = lines
      .map((l) => l[0]!)
      .filter((p) => {
        const first = p.statements[0]!.statement;
        const from = parseDdMmYyToIso(first.period_from ?? "");
        return p.issuer.slug === older.issuer.slug && from != null && from > last.close && !!first.header.monto_facturado_anterior;
      })
      .sort((a, b) => a.statements[0]!.close.localeCompare(b.statements[0]!.close))[0];
    if (next) add(older, next, false);
  }
  return out;
}
