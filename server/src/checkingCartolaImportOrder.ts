/**
 * The order a run imports an account's cartolas in. The ledger guard takes a cartola only next to
 * what is already in the ledger (`checkingCartolaLedgerGuard.ts`), so where a statement is missing
 * the order decides which side of the hole is imported first: it must be the side of today. The
 * other side then imports across the hole as a history gap (`bankHistoryGaps.ts`) when both
 * balances around it are printed.
 *
 * - No month on file: the longest run of cartolas whose printed balances follow each other up to
 *   the newest one, oldest first.
 * - Months on file: those from the first of them on, oldest first.
 * - Months before the first one: newest first, each one next to the history it extends backwards.
 *
 * A stable order: one month's documents keep theirs.
 */
import type { ParsedCheckingCartola } from "./checkingCartolaParse.js";

type Balances = Pick<ParsedCheckingCartola, "period_month" | "saldo_inicial_clp" | "saldo_final_clp">;

/** Whether `next` can follow `previous`: a balance neither prints says nothing against it. */
function follows(previous: Balances, next: Balances): boolean {
  if (previous.period_month >= next.period_month) return false;
  return previous.saldo_final_clp == null || next.saldo_inicial_clp == null || previous.saldo_final_clp === next.saldo_inicial_clp;
}

/** The longest chain of `ordered` (oldest first) that ends at its newest month. */
function chainToNewest<T extends { cartola: Balances }>(ordered: readonly T[]): T[] {
  type Link = { item: T; length: number; previous: Link | null };
  const links: Link[] = [];
  let end: Link | null = null;
  for (const item of ordered) {
    let previous: Link | null = null;
    // On a tie, the nearest one: the hole left out is the oldest possible.
    for (const l of links) if (follows(l.item.cartola, item.cartola) && l.length >= (previous?.length ?? 0)) previous = l;
    const link: Link = { item, length: (previous?.length ?? 0) + 1, previous };
    links.push(link);
    if (end == null || item.cartola.period_month > end.item.cartola.period_month || link.length > end.length) end = link;
  }
  const chain: T[] = [];
  for (let l = end; l != null; l = l.previous) chain.unshift(l.item);
  return chain;
}

export function cartolaImportOrder<T extends { cartola: Balances }>(cartolas: readonly T[], firstMonthOnFile: string | null): T[] {
  const ordered = [...cartolas].sort((a, b) => a.cartola.period_month.localeCompare(b.cartola.period_month));
  const chain = firstMonthOnFile == null ? chainToNewest(ordered) : [];
  const first = firstMonthOnFile ?? chain[0]?.cartola.period_month;
  if (first == null) return ordered;
  const inChain = new Set(chain);
  const rest = ordered.filter((c) => !inChain.has(c));
  const before = rest.filter((c) => c.cartola.period_month < first);
  before.sort((a, b) => b.cartola.period_month.localeCompare(a.cartola.period_month));
  return [...chain, ...rest.filter((c) => c.cartola.period_month >= first), ...before];
}
