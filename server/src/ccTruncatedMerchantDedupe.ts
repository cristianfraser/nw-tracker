/**
 * Drop open-bucket lines that re-list a fuller line of the same transaction.
 *
 * The unbilled month is written by sources that describe the SAME transaction at different
 * merchant widths. The one-shot dedupe key is `merchant | amount | date`, so the two renderings
 * never collide and both survive — the open month over-reports. Two signatures are known:
 *
 * 1. **Truncated merchant (2026-08-06).** Santander's web movements table — and, since
 *    2026-08-28, the nightly feed's PENDING-AUTHORIZATION rows — carry the merchant name cut at
 *    exactly **15 characters**; the settled row (feed, a day or two later) carries the full name.
 *    The bank sometimes restates the date when it settles, so even the dates can differ:
 *
 *        MERPAGO*PLANOUT            30/07  US$xxx,xx   (paste, truncated)
 *        MERPAGO*PLANOUTCANALDEVEN  31/07  US$xxx,xx   (feed, settled)
 *        FARMACITY LA PL            29/08  US$xx,xx    (feed, pending authorization)
 *        FARMACITY LA PLATA 2 4584  29/08  US$xx,xx    (feed, settled)
 *
 * 2. **Pending authorization → settled with terminal code (2026-09-05).** When the merchant
 *    name is SHORTER than the cut, the pending row is the whole short name — not a truncation,
 *    so rule 1 cannot claim it — and the settled row appends the acquirer's 4-digit terminal
 *    code, occasionally after extra words of the clearing name:
 *
 *        CHANA                      30/08  US$xxx,xx   (feed, pending)
 *        CHANA 7142                 30/08  US$xxx,xx   (feed, settled)
 *        BISONTE PALACE             02/09  US$xx,xx    (feed, pending)
 *        BISONTE PALACE HOTEL 4995  02/09  US$xx,xx    (feed, settled)
 *
 *    The pending name must be the settled name's core (everything before ` NNNN`) or a
 *    whole-word prefix of it. Only the spaced ` NNNN` form is recognised: when the settled name
 *    overflows the bank's 25-char field the code is glued on (`LA GUITARRITA CABALLI5080`), but
 *    a name that long was necessarily cut at 15 in its pending row, which is rule 1's domain.
 *
 * Both signatures are deliberately narrow: same amount to the cent in the same currency, and
 * for rule 1 the shorter string EXACTLY at the truncation width with dates within a few days
 * (a manual paste carries the authorization date, the feed's settled row may carry the next
 * day); for rule 2 the settled row must carry the terminal code and the dates must be the SAME
 * day — the feed keeps the date when it settles a pending authorization (13 of 13 pairs
 * observed 2026-08-29 → 09-05), so a short name on another day is a different purchase.
 * **Identical merchants never match**: a genuine repeat charge has the same merchant string,
 * and the one-shot key already handles true duplicates. (The feed's `APPLE.COM/BILL` pending
 * rows restate with the SAME merchant and the date shifted +1 — that pair is left alone on
 * purpose; it self-resolves at the facturación.)
 *
 * **One to one, open cycle only, never a plan's line (2026-12).** Each fuller row takes at most
 * one shorter row (identical twins pair in line-id order), only the lines of the open buckets
 * that are not stale (`isStaleOpenBucket`) are read, and a pair is never removed when either line
 * sits on a cuota plan's flow (`under_plan`: a converted line is the plan's line) or when the two
 * rows' listing types differ (a cuota-typed row vs a plain purchase: they are different
 * transactions the bank re-listed), or when a group of linked rows has more shorter rows than fuller
 * ones (some shorter row is a purchase of its own, and a later pass would otherwise take it for
 * the twin of a fuller row already claimed: `counts_differ`). Such pairs are returned as `skipped`, with the reason.
 *
 * It only ever fires when BOTH rows are present — a pending row whose settled twin has not
 * arrived is the sole evidence then, and correct to keep. The pass is idempotent: settled rows
 * never match each other, so re-running after a write finds nothing new.
 *
 * Deletion, not merge: the shorter row carries no field the fuller one lacks.
 */
import { db } from "./db.js";
import { billingMonthForManualLedgerPurchase, pdfClosedBillingMonthsForAccount } from "./cards/facturacion.js";
import { isStaleOpenBucket } from "./cards/facturacionByStatementDate.js";
import type { CardLinePlan } from "./cards/lineWriteSession.js";

import { parseDdMmYyToIso, WEB_PASTE_MERCHANT_TRUNCATION_WIDTH } from "nw-tracker-contracts";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { sameCoin } from "./matching/money.js";


export type MerchantDuplicateRule = "truncated" | "pending_authorization";

export type TruncatedMerchantDedupePlan = {
  /** The shorter row that would be removed. */
  line_id: number;
  /** The (closest-dated) fuller row it re-lists. */
  keep_line_id: number;
  rule: MerchantDuplicateRule;
  /** `shorter → fuller`, for the import report. */
  pair: string;
  /** Days between the two rows' transaction dates. */
  gap: number;
};

/** A pair that matches by merchant, amount and window but is left alone, with why. */
export type TruncatedMerchantDedupeSkipped = {
  line_id: number;
  keep_line_id: number;
  /** `under_plan`: a line is on a cuota plan's flow; `type_differs`: one row is cuota-typed, the other not (or another kind). */
  reason: "under_plan" | "type_differs" | "counts_differ";
  /** `shorter → fuller`, for the import report. */
  pair: string;
};

export type TruncatedMerchantDedupePlanResult = {
  plan: TruncatedMerchantDedupePlan[];
  skipped: TruncatedMerchantDedupeSkipped[];
};

export type TruncatedMerchantDedupeResult = CardLinePlan & {
  /** `shorter → fuller` pairs (rule 2 pairs tagged), for the import report. */
  removed_pairs: string[];
  /** Pairs that matched but were not removed (a plan's line, a differing listing type). */
  skipped: TruncatedMerchantDedupeSkipped[];
};

type BucketLine = {
  id: number;
  merchant: string | null;
  /** The line's amount in its own currency. */
  amount: number | null;
  currency: string;
  transaction_date: string | null;
  /** 1 when the line sits on a cuota plan's flow (a converted line stays there): the plan's line. */
  under_plan: 0 | 1;
  /** The listing type: the stored cuota tag, else the cuota type the feed's raw text names, else null (a plain purchase). */
  listing_type: string | null;
};

/**
 * The feed decoder keeps a row's raw text as `<Fecha> <Descripcion> <Comercio> <Importe>` (the
 * `Descripcion` is the bank's type: «COMPRA NORMAL», «CUOTA COMERCIO», …): the type is the slot
 * right after the date, never a word of the merchant that follows it.
 */
const RAW_CUOTA_TYPES: readonly [RegExp, string][] = [
  [/^\S+ (?:N\/CUOTAS PRECIO CONTADO|TRES CUOTAS (?:PRECIO )?CONTADO)(?: |$)/, "precio_contado"],
  [/^\S+ CUOTAS? COMERCIO(?: |$)/, "cuota_comercio"],
];

/** A line's listing type, as the feed's `Descripcion` printed it (kept in the raw text) or the tag the import stored from it. */
export function listingType(tag: string | null, raw: string | null): string | null {
  if (tag) return tag;
  const text = String(raw ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  for (const [re, kind] of RAW_CUOTA_TYPES) if (re.test(text)) return kind;
  return null;
}

function normalized(merchant: string | null): string {
  return String(merchant ?? "").trim().toUpperCase().replace(/\s+/g, " ");
}

/** Same money, same currency: each line's own amount, to the currency's coin. A line with no amount is no one's twin. */
function sameAmount(a: BucketLine, b: BucketLine): boolean {
  if (a.currency !== b.currency) return false;
  if (a.amount == null || b.amount == null || a.amount === 0) return false;
  return sameCoin(a.amount, b.amount, a.currency);
}

function daysApart(a: BucketLine, b: BucketLine): number | null {
  const isoA = parseDdMmYyToIso(String(a.transaction_date ?? ""));
  const isoB = parseDdMmYyToIso(String(b.transaction_date ?? ""));
  if (!isoA || !isoB) return null;
  const ms = Math.abs(Date.parse(`${isoA}T00:00:00Z`) - Date.parse(`${isoB}T00:00:00Z`));
  if (!Number.isFinite(ms)) return null;
  return Math.round(ms / 86_400_000);
}

/**
 * Rule 1 — `truncated` is the web table's cut of `full`: exactly the truncation width, and a
 * strict prefix.
 *
 * Equal strings are NOT a match — those are ordinary duplicates the one-shot key already handles,
 * and treating them here would silently delete a genuine second charge of the same amount.
 */
export function isTruncatedMerchantOf(truncated: string, full: string): boolean {
  const t = normalized(truncated);
  const f = normalized(full);
  if (t.length !== WEB_PASTE_MERCHANT_TRUNCATION_WIDTH) return false;
  if (f.length <= t.length) return false;
  return f.startsWith(t);
}

/** A settled international row: `<name> NNNN`, the acquirer's 4-digit terminal code last. */
const SETTLED_TERMINAL_CODE_RE = /^(.+) \d{4}$/;

/**
 * Rule 2 — `pending` is the feed's pending-authorization rendering of `settled`: a merchant
 * name shorter than the truncation width (so rule 1 cannot claim it — a longer name would have
 * been cut), and `settled` is that name, or that name plus further words, followed by ` NNNN`.
 *
 * A pending name at or past the width is never matched here: at exactly 15 it is rule 1's, and
 * the feed never renders a pending name wider than that.
 */
export function isPendingAuthorizationOf(pending: string, settled: string): boolean {
  const p = normalized(pending);
  const s = normalized(settled);
  if (p.length === 0 || p.length >= WEB_PASTE_MERCHANT_TRUNCATION_WIDTH) return false;
  const m = SETTLED_TERMINAL_CODE_RE.exec(s);
  if (!m) return false;
  const core = m[1];
  return core === p || core.startsWith(`${p} `);
}

function merchantDuplicateRule(shorter: string, longer: string): MerchantDuplicateRule | null {
  if (isTruncatedMerchantOf(shorter, longer)) return "truncated";
  if (isPendingAuthorizationOf(shorter, longer)) return "pending_authorization";
  return null;
}

function pairLabel(shorter: BucketLine, longer: BucketLine, rule: MerchantDuplicateRule): string {
  const base = `${normalized(shorter.merchant)} → ${normalized(longer.merchant)}`;
  return rule === "pending_authorization" ? `${base} [pending authorization]` : base;
}

/**
 * Plan (without writing) which of an account's **open-cycle web-paste** lines re-list a fuller twin.
 *
 * Scoped to the account's open buckets that are not stale (`isStaleOpenBucket`): a PDF statement is
 * the bank's own settled record and never carries a truncated or pending merchant, and a stale
 * bucket's lines belong to a closed facturación. One to one: a fuller row takes at most one shorter
 * row (closest date first, then line id, so identical twins pair in id order).
 */
export function planTruncatedMerchantDuplicates(accountId: number): TruncatedMerchantDedupePlanResult {
  const openBillingMonth = billingMonthForManualLedgerPurchase(accountId);
  const pdfClosed = pdfClosedBillingMonthsForAccount(accountId);
  const rows = db
    .prepare(
      `SELECT l.id, l.merchant, l.amount, l.currency, l.transaction_date, l.cuota_purchase_kind, l.raw_line,
              s.source_pdf,
              EXISTS (SELECT 1 FROM cc_installment_purchases p WHERE p.flow_id = l.flow_id) AS under_plan
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND s.source_kind = 'listing_open'
       ORDER BY l.id`
    )
    .all(accountId) as (Omit<BucketLine, "listing_type"> & {
    cuota_purchase_kind: string | null;
    raw_line: string | null;
    source_pdf: string;
  })[];
  const lines: BucketLine[] = rows
    .filter((r) => !isStaleOpenBucket(r, openBillingMonth, pdfClosed))
    .map((r) => ({
      id: r.id,
      merchant: r.merchant,
      amount: r.amount,
      currency: r.currency,
      transaction_date: r.transaction_date,
      under_plan: r.under_plan,
      listing_type: listingType(r.cuota_purchase_kind, r.raw_line),
    }));

  type Candidate = TruncatedMerchantDedupePlan & { shorter: BucketLine; longer: BucketLine };
  const eligible: Candidate[] = [];
  const skippedAll: (TruncatedMerchantDedupeSkipped & { rank: number })[] = [];
  for (const shorter of lines) {
    for (const longer of lines) {
      if (longer.id === shorter.id) continue;
      const rule = merchantDuplicateRule(shorter.merchant ?? "", longer.merchant ?? "");
      if (!rule) continue;
      if (!sameAmount(shorter, longer)) continue;
      const gap = daysApart(shorter, longer);
      if (gap == null) continue;
      if (gap > (rule === "truncated" ? MATCH_WINDOWS.truncated_merchant : MATCH_WINDOWS.pending_authorization).daysAfter) continue;
      const pair = pairLabel(shorter, longer, rule);
      if (shorter.under_plan || longer.under_plan) {
        skippedAll.push({ line_id: shorter.id, keep_line_id: longer.id, reason: "under_plan", pair, rank: gap });
        continue;
      }
      if (shorter.listing_type !== longer.listing_type) {
        skippedAll.push({ line_id: shorter.id, keep_line_id: longer.id, reason: "type_differs", pair, rank: gap });
        continue;
      }
      eligible.push({ line_id: shorter.id, keep_line_id: longer.id, rule, pair, gap, shorter, longer });
    }
  }
  // Closest first, then line ids: identical twins pair in id order and no fuller row takes two.
  // A group of linked rows (pairs sharing a line) with more shorter rows than fuller ones has a
  // shorter row that is a purchase of its own: pair nothing in it. Stable across passes, since a
  // cleanly paired group leaves no shorter row behind.
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = parent.get(x) ?? x;
    while ((parent.get(r) ?? r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  for (const c of eligible) parent.set(find(c.line_id), find(c.keep_line_id));
  const shorters = new Map<number, Set<number>>();
  const fullers = new Map<number, Set<number>>();
  for (const c of eligible) {
    const root = find(c.line_id);
    (shorters.get(root) ?? shorters.set(root, new Set()).get(root)!).add(c.line_id);
    (fullers.get(root) ?? fullers.set(root, new Set()).get(root)!).add(c.keep_line_id);
  }
  for (let i = eligible.length - 1; i >= 0; i--) {
    const c = eligible[i]!;
    const root = find(c.line_id);
    if (shorters.get(root)!.size <= fullers.get(root)!.size) continue;
    skippedAll.push({ line_id: c.line_id, keep_line_id: c.keep_line_id, reason: "counts_differ", pair: c.pair, rank: c.gap });
    eligible.splice(i, 1);
  }
  eligible.sort((a, b) => a.gap - b.gap || a.line_id - b.line_id || a.keep_line_id - b.keep_line_id);
  const shorterUsed = new Set<number>();
  const fullerUsed = new Set<number>();
  const plan: TruncatedMerchantDedupePlan[] = [];
  for (const c of eligible) {
    if (shorterUsed.has(c.line_id) || fullerUsed.has(c.keep_line_id)) continue;
    shorterUsed.add(c.line_id);
    fullerUsed.add(c.keep_line_id);
    plan.push({ line_id: c.line_id, keep_line_id: c.keep_line_id, rule: c.rule, pair: c.pair, gap: c.gap });
  }
  plan.sort((a, b) => a.line_id - b.line_id);
  const skipped = skippedAll
    .filter((k) => !shorterUsed.has(k.line_id))
    .sort((a, b) => a.line_id - b.line_id || a.keep_line_id - b.keep_line_id)
    .map(({ rank: _rank, ...k }) => k);
  return { plan, skipped };
}

/** The shorter re-listings to remove ({@link planTruncatedMerchantDuplicates}'s plan). */
export function planTruncatedMerchantDuplicateLines(accountId: number): TruncatedMerchantDedupePlan[] {
  return planTruncatedMerchantDuplicates(accountId).plan;
}

/**
 * The shorter re-listings to remove from an account's open-cycle web-paste buckets (see the plan above),
 * as the card-line funnel's plan: a category set on the cut or pending row belongs to the purchase,
 * so it is carried to the fuller row. Pairs left alone are named in `skipped`.
 */
export function planTruncatedMerchantDuplicateRemoval(accountId: number): TruncatedMerchantDedupeResult {
  const { plan, skipped } = planTruncatedMerchantDuplicates(accountId);
  return {
    deleteLineIds: plan.map((p) => p.line_id),
    carry: plan.map((p) => ({ fromLineId: p.line_id, toLineId: p.keep_line_id })),
    removed_pairs: plan.map((p) => p.pair).sort(),
    skipped,
  };
}
