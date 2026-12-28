import type Database from "better-sqlite3";
import { SEEDED_ASSET_GROUP_SLUGS } from "./assetGroupSeed.js";

/**
 * What an account is: the nearest group every database has. A group below it is named after the
 * account (its name, ticker or last digits), and a brokerage's leaf says what the person owns.
 */
export function accountKinds(db: Database.Database): Map<number, string> {
  const groups = new Map((db.prepare("SELECT id, slug, parent_id FROM asset_groups").all() as { id: number; slug: string; parent_id: number | null }[]).map((g) => [g.id, g]));
  const kindOf = (groupId: number): string => {
    for (let g = groups.get(groupId); g !== undefined; g = g.parent_id === null ? undefined : groups.get(g.parent_id)) {
      if (SEEDED_ASSET_GROUP_SLUGS.has(g.slug) && !/^brokerage_.*__/.test(g.slug)) return g.slug;
    }
    return "(other)";
  };
  return new Map((db.prepare("SELECT id, asset_group_id FROM accounts").all() as { id: number; asset_group_id: number }[]).map((a) => [a.id, kindOf(a.asset_group_id)]));
}
