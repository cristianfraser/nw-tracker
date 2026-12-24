import { isNotaDeCreditoMerchant, NOTA_DE_CREDITO_MATCH_MIN_CLP } from "./cards/notaDeCredito.js";
import { pesoScaledCardThreshold } from "./cards/planScale.js";
import { HOME_CURRENCY, isHomeCurrency, roundToCurrency } from "./displayUnits.js";
import type { ExpenseLineNotaPaired, FlowCcExpenseLineRowDraft, NotaDeCreditoRole } from "./expenseLineTypes.js";

/**
 * A card line's id. `statement_line_id` alone names no line: the drafts mix card lines, checking
 * movements, manual entries and payslip lines, each numbered on its own, so the same number is
 * several lines. Only {@link cardLineId} makes one, and only from a card line.
 */
type CardLineId = number & { readonly __cardLineId: never };

/** The line's id as a card line, or null when it is a line of another source. */
function cardLineId(line: Pick<FlowCcExpenseLineRowDraft, "source" | "statement_line_id">): CardLineId | null {
  return line.source === "cc" ? (line.statement_line_id as CardLineId) : null;
}

/** Card lines only: a nota is a card's credit and annuls a purchase of the same card. */
export type NotaDeCreditoPairingResult = {
  annulledPurchaseIds: Set<CardLineId>;
  matchedNotaIds: Set<CardLineId>;
  unmatchedNotaIds: Set<CardLineId>;
  /** Each matched nota's line → the line of the purchase it was paired with. */
  purchaseLineByNotaId: Map<CardLineId, CardLineId>;
};

/** A card line among the drafts, with its id. */
type CardLine = { line: FlowCcExpenseLineRowDraft; id: CardLineId };

function cardLines(lines: readonly FlowCcExpenseLineRowDraft[]): CardLine[] {
  return lines.flatMap((line) => {
    const id = cardLineId(line);
    return id == null ? [] : [{ line, id }];
  });
}

function linePurchaseDateIso(line: FlowCcExpenseLineRowDraft): string {
  return line.purchase_on ?? line.occurred_on;
}

function isNotaDeCreditoLine({ line }: CardLine): boolean {
  return isNotaDeCreditoMerchant(line.merchant) && line.amount_clp < 0;
}

function isPurchaseMatchCandidate({ line }: CardLine): boolean {
  return line.amount_clp > 0;
}

/**
 * What a nota is worth and must equal to annul a purchase: on a peso-frame card the line's pesos
 * (its frame figure, as ever); on a card billing in another frame its own amount in its own
 * currency — the nota reverses the charge as printed, and frame figures of two facturaciones need
 * not agree.
 */
function nativeMatchAmount(line: FlowCcExpenseLineRowDraft): { value: number; currency: string } {
  const billing = line.billing_value;
  if (billing == null || isHomeCurrency(billing.currency)) return { value: Math.abs(line.amount_clp), currency: HOME_CURRENCY };
  if (line.amount) return { value: Math.abs(line.amount.value), currency: line.amount.currency };
  const usd = line.amount_usd; // convention-ok: a dollar card line's own amount lives in the legacy dollar field
  if (usd != null && usd !== 0) return { value: Math.abs(usd), currency: "usd" }; // convention-ok: same field, its currency
  return { value: Math.abs(line.amount_clp), currency: HOME_CURRENCY };
}

function nativeMatchKey(line: FlowCcExpenseLineRowDraft): string {
  const m = nativeMatchAmount(line);
  // Rounded to the coin: a computed amount with float noise must key like the stored one.
  return `${m.currency}|${roundToCurrency(m.value, m.currency)}`;
}

export function pairNotaDeCreditoAnnulments(
  lines: readonly FlowCcExpenseLineRowDraft[]
): NotaDeCreditoPairingResult {
  const annulledPurchaseIds = new Set<CardLineId>();
  const matchedNotaIds = new Set<CardLineId>();
  const unmatchedNotaIds = new Set<CardLineId>();
  const purchaseLineByNotaId = new Map<CardLineId, CardLineId>();

  const usedPurchaseIds = new Set<CardLineId>();
  const ofCards = cardLines(lines);

  const purchases = ofCards
    .filter(isPurchaseMatchCandidate)
    .map(({ line, id }) => ({
      line,
      id,
      purchaseDate: linePurchaseDateIso(line),
      matchKey: nativeMatchKey(line),
    }))
    .sort((a, b) => a.purchaseDate.localeCompare(b.purchaseDate));

  const notas = ofCards
    .filter(isNotaDeCreditoLine)
    .map(({ line, id }) => ({
      line,
      id,
      notaDate: linePurchaseDateIso(line),
      native: nativeMatchAmount(line),
      matchKey: nativeMatchKey(line),
    }))
    .sort((a, b) => a.notaDate.localeCompare(b.notaDate));

  for (const { line: nota, id: notaId, notaDate, native, matchKey } of notas) {
    // Below 10.000 pesos — 10,00 of a dollar or a euro — a nota annuls no purchase.
    if (native.value < pesoScaledCardThreshold(NOTA_DE_CREDITO_MATCH_MIN_CLP, native.currency)) {
      unmatchedNotaIds.add(notaId);
      continue;
    }

    let bestPurchaseId: CardLineId | null = null;
    let bestPurchaseDate = "";

    for (const { line: purchase, id: purchaseId, purchaseDate, matchKey: purchaseKey } of purchases) {
      if (usedPurchaseIds.has(purchaseId)) continue;
      if (purchase.account_id !== nota.account_id) continue;
      if (purchaseKey !== matchKey) continue;
      // Same-day pairs: an instant reversal (charge + nota on one day) must annul its
      // twin, not reach back to an older innocent same-amount purchase.
      if (purchaseDate > notaDate) continue;
      if (purchaseDate > bestPurchaseDate) {
        bestPurchaseId = purchaseId;
        bestPurchaseDate = purchaseDate;
      }
    }

    if (bestPurchaseId == null) {
      // Large standalone credits without a matching purchase count as abonos (negative amount).
      continue;
    }

    usedPurchaseIds.add(bestPurchaseId);
    annulledPurchaseIds.add(bestPurchaseId);
    matchedNotaIds.add(notaId);
    purchaseLineByNotaId.set(notaId, bestPurchaseId);
  }

  return { annulledPurchaseIds, matchedNotaIds, unmatchedNotaIds, purchaseLineByNotaId };
}

/** The role the pairing gives a card line; a line of another source has none. */
function notaDeCreditoRoleForLine(id: CardLineId, pairing: NotaDeCreditoPairingResult): NotaDeCreditoRole | undefined {
  if (pairing.annulledPurchaseIds.has(id)) return "annulled_purchase";
  if (pairing.matchedNotaIds.has(id)) return "matched_nota";
  if (pairing.unmatchedNotaIds.has(id)) return "unmatched_nota";
  return undefined;
}

export function enrichLinesWithNotaDeCreditoPairing(
  lines: readonly FlowCcExpenseLineRowDraft[]
): ExpenseLineNotaPaired[] {
  const pairing = pairNotaDeCreditoAnnulments(lines);
  return lines.map((line) => {
    const id = cardLineId(line);
    if (id == null) return line;
    const role = notaDeCreditoRoleForLine(id, pairing);
    if (role == null) return line;
    const purchaseLine = role === "matched_nota" ? pairing.purchaseLineByNotaId.get(id) : undefined;
    return { ...line, nota_credito_role: role, ...(purchaseLine == null ? {} : { refund_of_line_id: purchaseLine }) };
  });
}
