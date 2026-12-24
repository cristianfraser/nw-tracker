import { ccCardRegistry } from "./ccCardRegistry.js";
import { cardLast4ForCreditCardAccount } from "./cards/facturacion.js";
import { db } from "./db.js";
import { resolveMasterAccountIdForCardLast4 } from "./cards/config.js";

/**
 * Cards whose statements/installments are tracked on the successor card.
 * PDF filenames may still contain the old last4; imports route to the target account.
 * Real card last4s live in gitignored `cfraser/cc-cards.json` (see ccCardRegistry).
 */
function importRedirectLast4(): Readonly<Record<string, string>> {
  return ccCardRegistry().import_redirect_last4;
}

export function normalizeCcImportCardLast4(last4: string): string {
  const l4 = String(last4 ?? "").trim();
  if (!l4) return l4;
  return importRedirectLast4()[l4] ?? l4;
}

/**
 * Resolve master account for PDF/CSV import: the card's own last4 (after consolidation redirects),
 * else the one card with statements of that plastic (a line's later plastics, `cards/newPlastics.ts`).
 */
export function resolveMasterAccountIdForImportCardLast4(last4: string): number | null {
  const l4 = normalizeCcImportCardLast4(last4);
  if (!l4) return null;
  const own = resolveMasterAccountIdForCardLast4(l4);
  if (own != null) return own;
  const billed = db.prepare(`SELECT DISTINCT account_id FROM cc_statements WHERE card_last4 = ?`).all(l4) as { account_id: number }[];
  if (billed.length > 1) throw new Error(`card ·${l4} has statements on accounts ${billed.map((r) => r.account_id).join(", ")}`);
  return billed[0]?.account_id ?? null;
}

/**
 * Physical card last4s billed on one CC master (titular + distinct statement card_last4). The
 * titular is `credit_card_account_config.card_last4`, the card identity — a master without one
 * is a data problem and throws.
 */
export function associatedCardLast4sForMaster(masterId: number): string[] {
  const titular = cardLast4ForCreditCardAccount(masterId);
  if (!titular) {
    throw new Error(`Credit card master ${masterId} has no credit_card_account_config.card_last4`);
  }

  const statementRows = db
    .prepare(
      `SELECT DISTINCT card_last4 FROM cc_statements
       WHERE account_id = ? AND card_last4 IS NOT NULL AND TRIM(card_last4) != ''`
    )
    .all(masterId) as { card_last4: string }[];

  const last4s = new Set<string>([titular]);
  for (const { card_last4 } of statementRows) {
    const l4 = String(card_last4).trim();
    if (l4) last4s.add(l4);
  }

  return [...last4s].sort((a, b) => {
    if (a === titular && b !== titular) return -1;
    if (b === titular && a !== titular) return 1;
    return a.localeCompare(b);
  });
}

