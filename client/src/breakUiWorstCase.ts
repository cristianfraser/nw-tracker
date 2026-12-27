/**
 * Dev-only break-ui data mode (the dev panel's «Data» tool, `devPanel.ts`): «worst» swaps display text in every JSON payload for realistic
 * worst-case values (long, unbreakable, one-letter, diacritics, CJK, emoji). Numbers, ids, keys,
 * slugs and array lengths are never touched, so the server's totals still agree with their rows.
 * Set by `?data=worst` or the dev panel, kept for the tab (sessionStorage) so it survives in-app
 * navigation. Never active in production builds.
 */

const WORST_TEXT = [
  "Aleksandra Wiśniewska-Kowalczyk — Cuenta Corriente Principal en Pesos",
  "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
  "J",
  "Benachrichtigungseinstellungen-Sparkonto",
  "Đặng Thị Ngọc Hân",
  "王秀英的投资账户",
  "🦊 Fox",
  "MERCADOPAGO*MERCADOLIBRE SANTIAGO CHL 0987654321 CUOTA 03/12",
  "Q3 Board Deck — FINAL (revised) v12 [approved by legal].pdf",
  "Christopher Alexander Montgomery III",
  "Seán O'Brien-Ó Súilleabháin <b>&amp;</b>", // convention-ok: dev-only break-ui test data, never shown in a build
  "Jo",
];

/** Fields whose value is free display text in the DTOs (server/contracts/src/dto). */
const TEXT_FIELDS = new Set([
  "name",
  "account_name",
  "from_account_name",
  "to_account_name",
  "counterpart_account_name",
  "linked_account_name",
  "cash_account_name",
  "deposit_account_name",
  "merchant",
  "description",
  "note",
  "notes",
  "title",
  "body",
  "display_name",
  "short_name",
  "employer_name",
  "product_name",
  "store_name",
  "brand_name",
  "file_name",
  "group_label",
  "account_label",
  "category_label",
  "label",
]);

/** A value that looks like an identifier or i18n key, not prose. */
function looksLikeKey(s: string): boolean {
  if (s.length === 0) return true;
  if (/^[a-z0-9_.:|-]+$/.test(s)) return true; // slug, enum, i18n key
  if (/^[A-Z0-9.^=_-]{1,12}$/.test(s)) return true; // ticker, currency code
  return false;
}

const DATA_MODE_STORAGE_KEY = "nw-tracker.dev.dataMode";

export type BreakUiMode = "worst" | null;

export function breakUiMode(): BreakUiMode {
  if (!import.meta.env.DEV || typeof window === "undefined") return null;
  const fromUrl = new URLSearchParams(window.location.search).get("data");
  if (fromUrl === "worst") sessionStorage.setItem(DATA_MODE_STORAGE_KEY, "worst");
  else if (fromUrl != null) sessionStorage.removeItem(DATA_MODE_STORAGE_KEY);
  return sessionStorage.getItem(DATA_MODE_STORAGE_KEY) === "worst" ? "worst" : null;
}

/** Switches the data mode for this tab; the caller reloads so every payload is fetched again. */
export function setBreakUiMode(mode: BreakUiMode): void {
  if (mode) sessionStorage.setItem(DATA_MODE_STORAGE_KEY, mode);
  else sessionStorage.removeItem(DATA_MODE_STORAGE_KEY);
}

export function applyWorstCase<T>(value: T): T {
  let i = 0;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v == null || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (typeof child === "string" && TEXT_FIELDS.has(k) && !looksLikeKey(child)) {
        out[k] = WORST_TEXT[i++ % WORST_TEXT.length];
      } else {
        out[k] = walk(child);
      }
    }
    return out;
  };
  return walk(value) as T;
}
