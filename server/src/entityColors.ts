import {
  colorRgbOfLargestBalanceAccount,
  normalizeColorRgbInput,
  resolvePortfolioGroupColorRgb,
  rgbTripletToCss,
} from "./chartColorRgb.js";
import { loadColorTree, prettyRgbTripletForAccountId } from "./colorTree.js";
import { db } from "./db.js";
import { assignDefaultAccountColor } from "./defaultColors.js";

export type EntityColorPatchResult = { color_rgb: string | null; color: string };

/** An account's colour; null clears a picked one: the account gets a default again, dealt with the others from then on. */
export function updateAccountColorRgb(
  accountId: number,
  raw: unknown
): EntityColorPatchResult | null {
  const exists = db.prepare(`SELECT 1 AS o FROM accounts WHERE id = ?`).get(accountId) as { o: number } | undefined;
  if (!exists) return null;
  if (raw === null) {
    if (loadColorTree(db).accountById.has(accountId)) {
      const given = assignDefaultAccountColor(db, accountId);
      return { color_rgb: given, color: rgbTripletToCss(given) };
    }
    // Filed under no bucket (a bare account of the API): there is no palette to give it one from.
    db.prepare(`UPDATE accounts SET color_rgb = NULL, default_color_rgb = NULL WHERE id = ?`).run(accountId);
    return { color_rgb: null, color: rgbTripletToCss(prettyRgbTripletForAccountId(accountId)) };
  }
  const color_rgb = normalizeColorRgbInput(raw);
  if (!color_rgb) return null;
  db.prepare(`UPDATE accounts SET color_rgb = ?, default_color_rgb = NULL WHERE id = ?`).run(color_rgb, accountId);
  return { color_rgb, color: rgbTripletToCss(color_rgb) };
}

/** A Pasivos group's colour (`liability_groups.color_rgb`); null clears it back to its largest member's. */
export function updateLiabilityGroupColorRgb(slug: string, raw: unknown): EntityColorPatchResult | null {
  const row = db.prepare(`SELECT id FROM liability_groups WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (!row) return null;
  if (raw === null) {
    db.prepare(`UPDATE liability_groups SET color_rgb = NULL, default_color_rgb = NULL WHERE slug = ?`).run(slug);
    const members = db
      .prepare(`SELECT account_id FROM liability_group_items WHERE group_id = ? AND item_kind = 'account'`)
      .all(row.id) as { account_id: number }[];
    return { color_rgb: null, color: rgbTripletToCss(colorRgbOfLargestBalanceAccount(members.map((m) => m.account_id))) };
  }
  const color_rgb = normalizeColorRgbInput(raw);
  if (!color_rgb) return null;
  db.prepare(`UPDATE liability_groups SET color_rgb = ?, default_color_rgb = NULL WHERE slug = ?`).run(color_rgb, slug);
  return { color_rgb, color: rgbTripletToCss(color_rgb) };
}

export function updatePortfolioGroupColorRgb(
  slug: string,
  raw: unknown
): EntityColorPatchResult | null {
  const row = db.prepare(`SELECT id FROM portfolio_groups WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (!row) return null;
  if (raw === null) {
    db.prepare(`UPDATE portfolio_groups SET color_rgb = NULL, default_color_rgb = NULL WHERE slug = ?`).run(slug);
    const resolved = resolvePortfolioGroupColorRgb(row.id);
    return { color_rgb: null, color: rgbTripletToCss(resolved) };
  }
  const color_rgb = normalizeColorRgbInput(raw);
  if (!color_rgb) return null;
  db.prepare(`UPDATE portfolio_groups SET color_rgb = ?, default_color_rgb = NULL WHERE slug = ?`).run(color_rgb, slug);
  return { color_rgb, color: rgbTripletToCss(color_rgb) };
}

/** Declares or clears a portfolio group as a basket (`portfolio_groups.basket`); null on an unknown slug or a non-boolean. */
export function updatePortfolioGroupBasket(slug: string, raw: unknown): { basket: boolean } | null {
  if (typeof raw !== "boolean") return null;
  const r = db.prepare(`UPDATE portfolio_groups SET basket = ? WHERE slug = ?`).run(raw ? 1 : 0, slug);
  return r.changes === 0 ? null : { basket: raw };
}
