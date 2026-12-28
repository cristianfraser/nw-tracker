/**
 * The colour an account is drawn in, on every page and in every payload: its stored one, or a quiet tone of its group when
 * it is one of the small ones of a crowded bucket. Twenty saturated bands cannot be told apart, so only the
 * largest few of a bucket keep theirs. The control panel's pickers show the stored one.
 *
 * - The rank is the account's in its whole bucket (Brokerage with its groups, …), so it is drawn the same on each page.
 * - It is by the last month's end, so that a day's move does not swap two accounts at the cut; an
 *   account with nothing then counts with its value of the last closed day (`orderingCloseYmd`: today's reads live
 *   prices, and every payload with a colour would depend on them). A debt counts by its size.
 * - History is drawn by the same rank: a sold position is quiet in old charts too.
 * - A colour stored without its default (`default_color_rgb`) may be a person's choice and is never muted, though its
 *   account counts among the largest. A group is never muted: its accounts' quiet tone comes from its colour, picked or not.
 * - A colour never takes a page down: an account whose value cannot be worked out ranks as holding nothing, and the
 *   surfaces that show the value say what is wrong with it.
 */
import { mutedToneOf } from "nw-tracker-contracts/defaultPalette";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { newCacheDepNode, runInCacheDepNode } from "./cacheDependencies.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { accountsUnder, type ColorTreeAccount, groupHueRgb, loadColorTree, prettyRgbTripletForAccountId } from "./colorTree.js";
import { db, dbInTransaction } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { onDefaultColor } from "./defaultColors.js";
import { orderingCloseYmd, priorMonthEndYmd } from "./periodAnchorDates.js";

/** A bucket of up to this many accounts with value is readable as it is. */
const ROOMY_ACCOUNTS = 6;
/** How many of a crowded bucket's accounts keep their colour. */
const LOUD_ACCOUNTS = 8;

const storedColorStmt = db.prepare(`SELECT color_rgb FROM accounts WHERE id = ?`);

/** The account's own colour, as stored; one left without any reads as its generated one. */
export function storedAccountColorRgb(accountId: number): string {
  const row = storedColorStmt.get(accountId) as { color_rgb: string | null } | undefined;
  return row?.color_rgb ?? prettyRgbTripletForAccountId(accountId);
}

function rankSize(accountId: number, today: string): number {
  const at = (ymd: string): number => {
    try {
      // In a node of its own: a closed day's value that passed a live gate must not make every payload with a colour live.
      return Math.abs(runInCacheDepNode(newCacheDepNode(), () => accountMarkClpAtYmd(accountId, ymd))?.value_clp ?? 0);
    } catch {
      return 0;
    }
  };
  return at(priorMonthEndYmd(today)) || at(orderingCloseYmd());
}

/** Larger first; equal ones by what names them on every install, never by the row's id alone. */
function byRank(x: { size: number; account: ColorTreeAccount }, y: typeof x): number {
  if (x.size !== y.size) return y.size - x.size;
  if (x.account.identity !== y.account.identity) return x.account.identity < y.account.identity ? -1 : 1;
  return x.account.id - y.account.id;
}

const mutable = (a: ColorTreeAccount): boolean => a.color_rgb === null || onDefaultColor(a);

/** The accounts drawn in a muted tone today, with it. */
function mutedColors(today: string): Map<number, string> {
  const muted = new Map<number, string>();
  for (const bucket of loadColorTree(db).buckets) {
    const accounts = accountsUnder(bucket);
    if (accounts.length <= ROOMY_ACCOUNTS || !accounts.some(mutable)) continue;
    const held = accounts.map((account) => ({ account, size: rankSize(account.id, today) })).filter((a) => a.size > 0);
    if (held.length <= ROOMY_ACCOUNTS) continue;
    const loud = new Set(held.sort(byRank).slice(0, LOUD_ACCOUNTS).map((a) => a.account.id));
    for (const a of accounts) if (!loud.has(a.id) && mutable(a)) muted.set(a.id, mutedToneOf(groupHueRgb(a.group)));
  }
  return muted;
}

/**
 * The colour every payload draws an account in. Inside a transaction it is the stored one: nothing built there is served,
 * and an import that reads the tree between its writes would value every account again each time.
 */
export function getAccountColorRgb(accountId: number): string {
  if (dbInTransaction()) return storedAccountColorRgb(accountId);
  const today = chileCalendarTodayYmd();
  return dbStateMemo("muted_account_colors", today, () => mutedColors(today)).get(accountId) ?? storedAccountColorRgb(accountId);
}

/** What a tree leaf or an account row states: the colour it is drawn in, and its stored one when that is another (what a picker shows). */
export function accountColorFields(accountId: number): { color_rgb: string; stored_color_rgb?: string } {
  const color_rgb = getAccountColorRgb(accountId);
  const stored = storedAccountColorRgb(accountId);
  return stored === color_rgb ? { color_rgb } : { color_rgb, stored_color_rgb: stored };
}
