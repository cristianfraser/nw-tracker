import { resolvePortfolioGroupColorRgb } from "./chartColorRgb.js";
import { db } from "./db.js";
export type PortfolioTreeNode =
  | {
      kind: "group";
      id: number;
      slug: string;
      label: string;
      sort_order: number;
      color_rgb: string;
      color: string;
      children: PortfolioTreeNode[];
    }
  | {
      kind: "account";
      account_id: number;
      name: string;
      sort_order: number;
      color_rgb: string;
      color: string;
    };

export function portfolioGroupColorRgbBySlug(slug: string): string | null {
  const row = db.prepare(`SELECT id FROM portfolio_groups WHERE slug = ?`).get(slug) as
    | { id: number }
    | undefined;
  if (!row) return null;
  return resolvePortfolioGroupColorRgb(row.id);
}

