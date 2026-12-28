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
 * - A colour stored without its default (`default_color_rgb`) may be a person's choice and is never muted.
 */
import { mutedToneOf } from "nw-tracker-contracts/defaultPalette";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { accountsUnder, type ColorTreeAccount, groupHueRgb, loadColorTree, prettyRgbTripletForAccountId } from "./colorTree.js";
import { db } from "./db.js";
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
  const at = (ymd: string) => Math.abs(accountMarkClpAtYmd(accountId, ymd)?.value_clp ?? 0);
  return at(priorMonthEndYmd(today)) || at(orderingCloseYmd());
}

const mutable = (a: ColorTreeAccount): boolean => a.color_rgb === null || onDefaultColor(a);

/** The accounts drawn in a muted tone today, with it. */
function mutedColors(today: string): Map<number, string> {
  const muted = new Map<number, string>();
  for (const bucket of loadColorTree(db).buckets) {
    const accounts = accountsUnder(bucket);
    if (accounts.length <= ROOMY_ACCOUNTS) continue;
    const held = accounts.map((a) => ({ id: a.id, size: rankSize(a.id, today) })).filter((a) => a.size > 0);
    if (held.length <= ROOMY_ACCOUNTS) continue;
    const loud = new Set(held.sort((x, y) => y.size - x.size || x.id - y.id).slice(0, LOUD_ACCOUNTS).map((a) => a.id));
    for (const a of accounts) if (!loud.has(a.id) && mutable(a)) muted.set(a.id, mutedToneOf(groupHueRgb(a.group)));
  }
  return muted;
}

/** The colour every payload draws an account in. */
export function getAccountColorRgb(accountId: number): string {
  const today = chileCalendarTodayYmd();
  return dbStateMemo("muted_account_colors", today, () => mutedColors(today)).get(accountId) ?? storedAccountColorRgb(accountId);
}

/** What a tree leaf states: the colour it is drawn in, and its stored one when that is another (what a picker shows). */
export function accountColorFields(accountId: number): { color_rgb: string; stored_color_rgb?: string } {
  const color_rgb = getAccountColorRgb(accountId);
  const stored = storedAccountColorRgb(accountId);
  return stored === color_rgb ? { color_rgb } : { color_rgb, stored_color_rgb: stored };
}

/** The same for a row of an account list, which states no colour for an account that stores none. */
export function accountRowColorFields(accountId: number, stored: string | null): { color_rgb: string | null; stored_color_rgb?: string } {
  return stored === null ? { color_rgb: null } : accountColorFields(accountId);
}
