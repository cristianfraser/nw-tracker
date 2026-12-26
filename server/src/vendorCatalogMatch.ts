/**
 * The vendor catalog (`vendor_catalog`, migration 248): how a name the bank, a receipt or a
 * transfer mail prints is shown. One entry per (kind, pattern):
 *
 *   - `exact`  — the folded name equals the pattern («COM.MANTENCION PLAN» → «Comisión mantención plan»)
 *   - `prefix` — the folded name starts with it («AMZN MKTP US*…» → «Amazon.com»)
 *   - `branch` — the folded name is the pattern, or the pattern + a space + a branch: the brand with
 *                the branch in parentheses («JUMBO RANCAGUA» → «Jumbo (Rancagua)»)
 *   - `rut`    — a transfer counterparty's RUT (digits + verifier, no dots or dash) → its name
 *
 * Patterns are stored folded (`foldVendorName`): upper case, no accents, single spaces. A new
 * database has no entries; `source = 'seed'` rows exist only where the old migrations wrote them.
 * The user's own entries — people, RUTs, places — are personal data, loaded from an untracked file
 * (`server/scripts/load-vendor-catalog.ts`, `source = 'user'`), and win over a seed entry of the
 * same pattern because they are matched first.
 *
 * Pure: no database access, so the migration hooks can match names while `db.ts` is loading;
 * `vendorCatalog.ts` adds the loaders.
 */
import { normalizeRut, WEB_PASTE_MERCHANT_TRUNCATION_WIDTH } from "nw-tracker-contracts";
import { foldVendorName, stripLegalSuffix, titleCaseName } from "./expenseNameText.js";
import { placeBranch } from "./chilePlaces.js";

export { foldVendorName };

export type VendorCatalogKind = "exact" | "prefix" | "branch" | "rut";

/**
 * `choice`: a branch the user picked on an expense row among the places a cut name could be;
 * `spelling`: a cartola description's new spelling named as its old one was (a month imported
 * again in place, `checkingRestatementCarry.ts`), consulted only when no other entry matches.
 * Neither is touched by the user-file loader.
 */
export type VendorCatalogSource = "seed" | "user" | "choice" | "spelling";

export type VendorCatalogEntry = {
  kind: VendorCatalogKind;
  pattern: string;
  display: string;
  source: VendorCatalogSource;
};

/** The statement's merchant column width; a name this long (spaces collapsed, a few less) may be cut. */
const STATEMENT_MERCHANT_WIDTH = 22;
/** How much shorter than its width a cut name may read: the bank collapses spaces after cutting. */
const CUT_SLACK = 4;

/**
 * How a name was printed, for where it may have been cut: `statement` (the default: the statement's
 * 22-character column) or `listing` (the web table and the feed's pending rows, cut at 15:
 * «SALCOBRAND LOS» is «SALCOBRAND LOS PRESIDENTES»).
 */
export type VendorNamePrint = "statement" | "listing";

function mayBeCut(folded: string, printed: VendorNamePrint): boolean {
  const width = printed === "listing" ? WEB_PASTE_MERCHANT_TRUNCATION_WIDTH : STATEMENT_MERCHANT_WIDTH;
  return folded.length >= width - CUT_SLACK;
}

/** The shared RUT rule (`nw-tracker-contracts`), re-exported for server/scripts/load-vendor-catalog.ts. */
export { normalizeRut };

/**
 * A branch as the bank prints it, readable: store codes before a place dropped («L100 SAN MIGUEL» →
 * «San Miguel»), a store number kept («SB 731» → «731», «CV 1034» → «1034», «LAS COND 1234» →
 * «Las Condes 1234»),
 * a trailing dot dropped, places spelled out (`chilePlaces.ts`). A branch a receipt already sets
 * apart — «- Aurora», «(Aurora)» — is unwrapped first, so it is not wrapped twice. `cut`: the
 * printed name may have been cut, so a branch ending mid-word may complete to its place.
 */
function branchName(rest: string, cut: boolean): { text: string; choices: string[] | null } {
  const unwrapped = rest
    .trim()
    .replace(/^[-–]\s*/, "")
    .replace(/^\(([^()]*)\)$/, "$1")
    .replace(/\.+$/, "")
    .trim();
  const cleaned = unwrapped
    .replace(/^(?:[A-Z]?\d{2,}\s+)+/i, "")
    // A chain's own code letters before a bare store number («CV 1034») name nothing.
    .replace(/^[A-Z]{1,3}\s+(?=\d+$)/, "")
    .trim();
  // A «branch» that is only the brand's legal form («MI MARKET S.A.»), or its country with one
  // («DECATHLON CHILE SPA»), is no branch.
  const unsuffixed = stripLegalSuffix(`_ ${cleaned}`);
  if (!cleaned || unsuffixed === "_" || (unsuffixed !== `_ ${cleaned}` && /^_ chile$/i.test(unsuffixed))) {
    return { text: "", choices: null };
  }
  return placeBranch(titleCaseName(cleaned), cut);
}

export type VendorCatalogMatch = {
  display: string;
  /** The vendor the display names, without a branch entry's branch («Jumbo» for «Jumbo (Rancagua)»). */
  brand: string;
  /** A branch the cut name leaves open: each full display name it could be, for the user to pick. */
  branchChoices: string[] | null;
};

export type VendorCatalog = {
  /** The display name for a printed name, or null when no entry matches. */
  lookup(name: string): string | null;
  /** `lookup` with the branches a cut name could be; `printed` says where the name may have been cut. */
  match(name: string, printed?: VendorNamePrint): VendorCatalogMatch | null;
  /** The display name for a counterparty's RUT, or null. */
  lookupRut(rut: string | null): string | null;
};

const SOURCE_ORDER: Record<VendorCatalogSource, number> = { user: 0, choice: 1, seed: 2, spelling: 3 };

/**
 * `exactBrand`: what an exact entry's brand is. `base` (the rule): a display «Brand (branch)» whose
 * Brand is another entry's name has that Brand («ESQUINA 1» → «Novo Market (Esquina 1)» shares Novo Market's category
 * rule); any other display is its own brand. `display`: the display itself, as before migration 325
 * (only the migration reads the old catalog that way).
 */
export type VendorCatalogOptions = { exactBrand?: "base" | "display" };

export function vendorCatalogFromEntries(entries: readonly VendorCatalogEntry[], opts: VendorCatalogOptions = {}): VendorCatalog {
  // A carried spelling is consulted only when no other entry matches, exact or prefix: a user's
  // entry (or a seed) for the text always wins over it.
  const spellings = new Map(entries.filter((e) => e.source === "spelling").map((e) => [e.pattern, e.display]));
  // User entries first, then the user's branch picks, so both win over a seed entry of the same name.
  const ordered = [...entries].filter((e) => e.source !== "spelling").sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source]);
  const exact = new Map<string, string>();
  const rut = new Map<string, string>();
  const prefixes: { pattern: string; display: string; branch: boolean }[] = [];
  for (const e of ordered) {
    if (e.kind === "exact") {
      if (!exact.has(e.pattern)) exact.set(e.pattern, e.display);
    } else if (e.kind === "rut") {
      const key = normalizeRut(e.pattern);
      if (!rut.has(key)) rut.set(key, e.display);
    } else prefixes.push({ pattern: e.pattern, display: e.display, branch: e.kind === "branch" });
  }
  // Longest pattern first; a stable sort keeps user entries ahead of seed ones of the same length.
  prefixes.sort((a, b) => b.pattern.length - a.pattern.length);
  const brandNames = new Set(prefixes.map((p) => p.display));
  const exactBrandOf = (display: string): string => {
    if (opts.exactBrand === "display") return display;
    const base = /^(.+?) \([^()]+\)$/.exec(display)?.[1];
    return base && brandNames.has(base) ? base : display;
  };
  const match = (name: string, printed: VendorNamePrint = "statement"): VendorCatalogMatch | null => {
    const folded = foldVendorName(name);
    if (!folded) return null;
    const hit = exact.get(folded);
    if (hit != null) return { display: hit, brand: exactBrandOf(hit), branchChoices: null };
    for (const p of prefixes) {
      if (p.branch) {
        if (folded === p.pattern) return { display: p.display, brand: p.display, branchChoices: null };
        if (!folded.startsWith(`${p.pattern} `)) continue;
        // The branch keeps the printed text's own letters (accents included).
        const rest = branchName(
          name.trim().replace(/\s+/g, " ").slice(p.pattern.length + 1),
          mayBeCut(folded, printed)
        );
        return {
          display: rest.text ? `${p.display} (${rest.text})` : p.display,
          brand: p.display,
          branchChoices: rest.choices ? rest.choices.map((c) => `${p.display} (${c})`) : null,
        };
      }
      if (folded.startsWith(p.pattern)) return { display: p.display, brand: p.display, branchChoices: null };
    }
    const spelled = spellings.get(folded);
    if (spelled != null) return { display: spelled, brand: exactBrandOf(spelled), branchChoices: null };
    return null;
  };
  return {
    match,
    lookup(name) {
      return match(name)?.display ?? null;
    },
    lookupRut(r) {
      if (!r) return null;
      return rut.get(normalizeRut(r)) ?? null;
    },
  };
}

