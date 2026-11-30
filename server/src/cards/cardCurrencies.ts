import { ccIssuerBySlug } from "../ccIssuers.js";
import { db } from "../db.js";
import { HOME_CURRENCY } from "../displayUnits.js";
import { ccIssuerSlugForMasterAccount } from "../ccIssuerForAccount.js";
import { requireLoadedCurrency } from "../ingestCurrencies.js";
import { IngestRefusal } from "../ingestReceiver.js";
import { lineHasPesoDollarView } from "./lineAmountSql.js";

/**
 * The currencies a card's documents may carry (docs/any-currency-plan.md C3): pesos and dollars,
 * as every card's always have, and any currency the card's issuer declares it bills in
 * (`CC_ISSUERS[…].statement_currencies`). A currency the app does not know is `unknown_currency`;
 * a known one the issuer does not bill in is `unsupported_currency`, naming `where` — a 4xx through
 * the ingest route, never a 500.
 */
export function requireCardCurrency(code: string, accountId: number, where: string): string {
  requireLoadedCurrency(code, where);
  if (lineHasPesoDollarView(code)) return code;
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
 * (rounded to its coin); any other currency is a foreign side, converted into the frame at its own
 * rate. It belongs to the card and never changes with the display unit. Served as
 * `billing_currency` beside those figures.
 *
 * Wave 2 of the plan threads it through the billing core while it still answers pesos for every
 * card, so every payload and stored row stays as it was.
 */
export function cardBillingCurrency(accountId: number): string {
  void accountId;
  return HOME_CURRENCY; // wave 3 flips this to `cardPrimaryStatementCurrency(accountId)`
}

/**
 * The foreign currencies a card bills in: its issuer's statement currencies other than its billing
 * frame (`frame`, {@link cardBillingCurrency}) and every currency its own statements carry — the
 * currencies its facturaciones need a rate for, and the foreign sides an owed map seeds. Sorted,
 * dollars first (the card table's order).
 */
export function cardForeignCurrencies(accountId: number, frame: string): string[] {
  const set = new Set<string>(cardCurrencies(accountId));
  for (const r of stmtStatementCurrencies.all(accountId) as { currency: string }[]) set.add(r.currency);
  set.delete(frame);
  return [...set].sort((a, b) => (a === "usd" ? -1 : b === "usd" ? 1 : a.localeCompare(b)));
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

// convention-ok: the plan tables (`cc_installment_purchases.total_amount_clp`, …) store pesos until wave 4
const PLAN_STORAGE_CURRENCY = HOME_CURRENCY;

/**
 * Throws unless the card's frame is the currency the peso-named card storage holds (the plan tables,
 * `cc_facturado_payment_charges.amount_clp`): a figure read from that storage is a frame figure only
 * then — unlike {@link assertPlanStorageCurrency}, whether or not the card has a plan. `what` names
 * the reader. Returns the frame.
 */
export function assertFrameIsPlanStorage(accountId: number, what: string, frame: string = cardBillingCurrency(accountId)): string {
  if (frame === PLAN_STORAGE_CURRENCY) return frame;
  throw new Error(
    `${what}: card ${accountId} bills in ${frame.toUpperCase()} but the figure is stored in ` +
      `${PLAN_STORAGE_CURRENCY.toUpperCase()} — card storage in another frame than pesos needs wave 4 of docs/card-billing-frame-plan.md`
  );
}

const stmtHasPlan = db.prepare(`SELECT 1 FROM cc_installment_purchases WHERE account_id = ? LIMIT 1`);

/**
 * A cuota plan's amounts are in the card's frame currency by definition, but until wave 4 of
 * docs/card-billing-frame-plan.md the plan tables hold pesos only: a card with a plan row whose
 * frame is not pesos THROWS here instead of adding pesos to a frame sum. Called where the billing
 * core reads plan amounts into the frame.
 */
export function assertPlanStorageCurrency(accountId: number, frame: string = cardBillingCurrency(accountId)): void {
  if (frame === PLAN_STORAGE_CURRENCY) return;
  if (stmtHasPlan.get(accountId) != null) {
    throw new Error(
      `Account ${accountId}: the card bills in ${frame.toUpperCase()} but its cuota plans are stored in ` +
        `${PLAN_STORAGE_CURRENCY.toUpperCase()} — plans in another frame than pesos need wave 4 of docs/card-billing-frame-plan.md`
    );
  }
}

/**
 * The write-side twin of {@link assertPlanStorageCurrency}: throws whenever the card's frame is not
 * the currency the plan tables hold (pesos until wave 4 of docs/card-billing-frame-plan.md), whether
 * or not the card has a plan yet — so no plan, cuota payment or plan prepayment is ever written on
 * a card whose frame those peso columns cannot hold. Called by every writer of those rows, right
 * before it writes. `what` names the writer.
 */
export function assertPlanWriteCurrency(accountId: number, what: string, frame: string = cardBillingCurrency(accountId)): void {
  if (frame === PLAN_STORAGE_CURRENCY) return;
  throw new Error(
    `${what}: card ${accountId} bills in ${frame.toUpperCase()} but cuota plans are stored in ` +
      `${PLAN_STORAGE_CURRENCY.toUpperCase()} — plans in another frame than pesos need wave 4 of docs/card-billing-frame-plan.md`
  );
}
