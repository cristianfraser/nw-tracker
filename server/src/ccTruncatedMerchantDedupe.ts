/**
 * The listing renderings of one transaction at different merchant widths — the rules the listing
 * line planner (`cards/listingLinePlan.ts`, `listingMerchantsMatch`) pairs a row with its line on
 * file by, so a re-listing restates the line instead of adding a second one.
 *
 * 1. **Truncated merchant (2026-08-06).** Santander's web movements table — and, since
 *    2026-08-28, the nightly feed's PENDING-AUTHORIZATION rows — carry the merchant name cut at
 *    exactly **15 characters**; the settled row (feed, a day or two later) carries the full name.
 *
 *        MERPAGO*PLANOUT            30/07  US$xxx,xx   (paste, truncated)
 *        MERPAGO*PLANOUTCANALDEVEN  31/07  US$xxx,xx   (feed, settled)
 *
 * 2. **Pending authorization → settled with terminal code (2026-09-05).** When the merchant
 *    name is SHORTER than the cut (rule 1 is `merchantsSame`'s 15-character cut, `cards/purchases.ts`), the pending row is the whole short name and the settled row
 *    appends the acquirer's 4-digit terminal code, occasionally after extra words:
 *
 *        CHANA                      30/08  US$xxx,xx   (feed, pending)
 *        CHANA 7142                 30/08  US$xxx,xx   (feed, settled)
 *
 *    The pending name must be the settled name's core (everything before ` NNNN`) or a
 *    whole-word prefix of it; only the spaced ` NNNN` form is recognised. The feed keeps the date
 *    when it settles, so the planner asks this rule only on the same day.
 *
 * **Identical merchants never match**: a genuine repeat charge has the same merchant string. And
 * the listing type: the feed's `Descripcion` slot (`listingType`), so a cuota-typed row and a plain
 * purchase are told apart.
 */
import { WEB_PASTE_MERCHANT_TRUNCATION_WIDTH } from "nw-tracker-contracts";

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

/** A settled international row: `<name> NNNN`, the acquirer's 4-digit terminal code last. */
const SETTLED_TERMINAL_CODE_RE = /^(.+) \d{4}$/;

/**
 * Rule 2 — `pending` is the feed's pending-authorization rendering of `settled`: a merchant
 * name shorter than the truncation width (so rule 1 cannot claim it — a longer name would have
 * been cut), and `settled` is that name, or that name plus further words, followed by ` NNNN`.
 *
 * A pending name at or past the width is never matched here: at exactly 15 it is the cut rule's,
 * and the feed never renders a pending name wider than that.
 */
export function isPendingAuthorizationOf(pending: string, settled: string): boolean {
  const p = normalized(pending);
  const s = normalized(settled);
  if (p.length === 0 || p.length >= WEB_PASTE_MERCHANT_TRUNCATION_WIDTH) return false;
  const m = SETTLED_TERMINAL_CODE_RE.exec(s);
  if (!m) return false;
  const core = m[1];
  if (core === undefined) throw new Error(`ccTruncatedMerchantDedupe: settled name «${s}» matched without a core group`);
  return core === p || core.startsWith(`${p} `);
}
