import { ccIssuerBySlug } from "../ccIssuers.js";
import { db } from "../db.js";
import { HOME_CURRENCY } from "../displayUnits.js";
import { ccIssuerSlugForMasterAccount } from "../ccIssuerForAccount.js";
import { requireLoadedCurrency } from "../ingestCurrencies.js";
import { IngestRefusal } from "../ingestReceiver.js";

/**
 * The currencies a card's documents may carry (docs/any-currency-plan.md C3,
 * docs/card-billing-frame-plan.md decision 4): only those the card's issuer declares it bills in
 * (`CC_ISSUERS[…].statement_currencies`). A currency the app does not know is `unknown_currency`;
 * a known one the issuer does not bill in is `unsupported_currency`, naming `where` — a 4xx through
 * the ingest route, never a 500.
 */
export function requireCardCurrency(code: string, accountId: number, where: string): string {
  requireLoadedCurrency(code, where);
  const slug = ccIssuerSlugForMasterAccount(accountId);
  const issuer = ccIssuerBySlug(slug);
  const declared: readonly string[] = issuer
    ? [issuer.statement_currencies.primary, ...issuer.statement_currencies.secondary]
    : [];
  if (declared.includes(code)) return code;
  throw new IngestRefusal(
    "unsupported_currency",
    `${where}: ${code.toUpperCase()} is not a currency the card's issuer (${slug}) bills in`
  );
}

/** The currency the card's main statement is in (`CC_ISSUERS[…].statement_currencies.primary`). */
export function cardPrimaryStatementCurrency(accountId: number): string {
  const slug = ccIssuerSlugForMasterAccount(accountId);
  const issuer = ccIssuerBySlug(slug);
  if (!issuer) throw new Error(`Account ${accountId}: issuer ${slug} is not in CC_ISSUERS`);
  return issuer.statement_currencies.primary;
}

/**
 * The currencies a card bills in, as its issuer declares them: the primary statement currency
 * first, then the secondaries (`CC_ISSUERS[…].statement_currencies`).
 */
export function cardCurrencies(accountId: number): string[] {
  const slug = ccIssuerSlugForMasterAccount(accountId);
  const issuer = ccIssuerBySlug(slug);
  if (!issuer) throw new Error(`Account ${accountId}: issuer ${slug} is not in CC_ISSUERS`);
  return [issuer.statement_currencies.primary, ...issuer.statement_currencies.secondary];
}

/**
 * The card's billing frame currency (docs/card-billing-frame-plan.md): what its facturaciones,
 * cuota plans, month detail, historial and cupo figures are totalled in — the card's own currency,
 * its issuer's primary statement currency. A line, statement or payment in it counts as it is
 * (rounded to its coin); any other currency is another stream, converted into the frame at its own
 * rate. It belongs to the card and never changes with the display unit. Served as
 * `billing_currency` beside those figures.
 */
export function cardBillingCurrency(accountId: number): string {
  return cardPrimaryStatementCurrency(accountId);
}

/**
 * One facturación stream of a card (docs/card-statement-streams-plan.md §A): the card's statements,
 * open buckets, lines and plans in one currency, built by one set of rules whatever the currency.
 * The `frame` stream is the one in the card's billing frame ({@link cardBillingCurrency}); every
 * other stream's figures convert into it.
 */
export type CardStream = {
  accountId: number;
  currency: string;
  /** The stream in the card's billing frame currency (its totals' currency). */
  frame: boolean;
};

/**
 * The card's streams, the frame first: its issuer's statement currencies (the primary — the frame —,
 * then the secondaries) and every other currency a statement of the card is in. After the frame,
 * dollars first, then by code (the card table's order).
 */
export function cardStreams(accountId: number): CardStream[] {
  const frame = cardBillingCurrency(accountId);
  const set = new Set<string>(cardCurrencies(accountId));
  for (const r of stmtStatementCurrencies.all(accountId) as { currency: string }[]) set.add(r.currency);
  set.delete(frame);
  const others = [...set].sort((a, b) => (a === "usd" ? -1 : b === "usd" ? 1 : a.localeCompare(b)));
  return [
    { accountId, currency: frame, frame: true },
    ...others.map((currency) => ({ accountId, currency, frame: false })),
  ];
}

/** The card's stream in `currency` (a currency none of its streams is in throws). */
export function cardStreamIn(accountId: number, currency: string): CardStream {
  const stream = cardStreams(accountId).find((s) => s.currency === currency);
  if (!stream) throw new Error(`Account ${accountId}: the card has no ${currency.toUpperCase()} stream`);
  return stream;
}

const stmtStatementCurrencies = db.prepare(`SELECT DISTINCT currency FROM cc_statements WHERE account_id = ?`);

/**
 * Throws unless the card's billing frame is the home currency. A frame figure (a billing balance, a
 * post-close sum of frame values) is the card's value in pesos — what the `valuations` cache and
 * `accountMarkClpAtYmd` hold — only then; a card in another frame goes through its per-currency
 * walk (`ccOwedWalk.ts`) instead. `where` names the reader.
 */
export function assertCardFrameIsHome(accountId: number, where: string): void {
  const frame = cardBillingCurrency(accountId);
  if (frame === HOME_CURRENCY) return;
  throw new Error(
    `${where}: card ${accountId} bills in ${frame.toUpperCase()} — a figure in its billing frame is not its value in ` +
      `${HOME_CURRENCY.toUpperCase()}; value it through its per-currency walk`
  );
}

/**
 * Throws unless `currency` is the card's billing frame ({@link cardBillingCurrency}): for what works
 * only within one frame — a facturado payment charge, a card-to-card transfer, a financing link's
 * pool (a facturado is paid in the paid card's frame, docs/card-statement-streams-plan.md §C). `what`
 * names the caller. Returns the currency.
 */
export function requireFrameCurrency(
  accountId: number,
  currency: string,
  what: string,
  frame: string = cardBillingCurrency(accountId)
): string {
  if (currency === frame) return currency;
  throw new Error(`${what}: card ${accountId} bills in ${frame.toUpperCase()} — an amount in ${currency.toUpperCase()} is not in its frame`);
}

/**
 * The currencies the card's cuota plans are in (docs/card-statement-streams-plan.md §C: a plan's
 * currency is its statement's), in stream order (`cardStreams`: the frame first). A plan in a
 * currency none of the card's streams is in throws.
 */
export function cardPlanCurrencies(accountId: number): string[] {
  const stored = (stmtPlanCurrencies.all(accountId) as { currency: string }[]).map((r) => r.currency);
  if (stored.length === 0) return [];
  const streams = cardStreams(accountId).map((s) => s.currency);
  for (const c of stored) {
    if (!streams.includes(c)) throw new Error(`Account ${accountId}: a cuota plan in ${c.toUpperCase()}, a currency none of the card's streams is in`);
  }
  return streams.filter((c) => stored.includes(c));
}

/** {@link cardPlanCurrencies} after the frame's: the streams whose plans convert into the frame. */
export function cardNonFramePlanCurrencies(accountId: number): string[] {
  const frame = cardBillingCurrency(accountId);
  return cardPlanCurrencies(accountId).filter((c) => c !== frame);
}

const stmtPlanCurrencies = db.prepare(`SELECT DISTINCT currency FROM cc_installment_purchases WHERE account_id = ?`);
