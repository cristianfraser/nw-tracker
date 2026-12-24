import { GROUP_TAB_DEP_TOTAL, GROUP_TAB_VAL_TOTAL } from "./groupTabAggregation";
import type { AssetGroupSlug, TimeseriesAccountLine } from "./types";
import { deriveColor, entityCss, parseCssRgb, seriesColor, seriesTotalColor } from "./chartTheme";
import { dataFill } from "./dataColors";
import { defaultPaletteHex } from "nw-tracker-contracts/defaultPalette";

export function parseRgbTriplet(raw: string | null | undefined): [number, number, number] | null {
  if (!raw?.trim()) return null;
  const parts = raw.split(",").map((s) => parseInt(s.trim(), 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return [parts[0]!, parts[1]!, parts[2]!];
}

/**
 * A pill's background in the bucket's colour, muted: the same hue, its chroma and lightness a
 * step down (OKLCH), so a saturated chart colour does not glare as a filled shape. The chart lines
 * keep the full colour.
 */
export function mutedPillBackgroundRgb([r, g, b]: [number, number, number]): string {
  return dataFill(entityCss(`${r},${g},${b}`, `oklch(from rgb(${r},${g},${b}) calc(l * 0.9) calc(c * 0.8) h)`));
}

/**
 * Text on a background of this colour, in the same colour: its hue and chroma kept, only its
 * lightness moved (OKLCH) — dark on a light colour (white net worth, pale cyan cash), light on a
 * dark one. Relative luminance (sRGB) decides which side.
 */
export function tintedTextOnRgb([r, g, b]: [number, number, number]): string {
  const channel = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  const color = `rgb(${r},${g},${b})`;
  return luminance > 0.3 ? `oklch(from ${color} 0.32 c h)` : `oklch(from ${color} 0.93 calc(c * 0.6) h)`;
}

function rgbTripletToCss(raw: string | null | undefined, fallback = "#94a3b8"): string {
  const p = parseRgbTriplet(raw);
  if (!p) return fallback;
  return entityCss(p.join(","));
}

export function rgbTripletToHex(raw: string | null | undefined, fallback = "#94a3b8"): string {
  const p = parseRgbTriplet(raw);
  if (!p) return fallback;
  return `#${p.map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

export function chartStrokeFromRgbTriplet(
  colorRgb: string | null | undefined,
  fallback = DEFAULT_LINE_COLORS[0]!
): string {
  return strokeFromAccountColorRgb(colorRgb) ?? fallback;
}

function strokeFromAccountColorRgb(colorRgb: string | null | undefined): string | undefined {
  if (!colorRgb) return undefined;
  return rgbTripletToCss(colorRgb);
}

/** Mix stroke toward white so “aportes acum.” reads as the same hue as valorización, one step lighter. Hex only: a stored `rgb()` stays. */
export function lightenStrokeForAccumulated(baseStroke: string, mixTowardWhite = 0.42): string {
  return deriveColor(baseStroke, (own) => {
    const rgb = own.startsWith("rgb") ? null : parseCssRgb(own);
    if (!rgb) return own;
    const w = Math.min(1, Math.max(0, mixTowardWhite));
    return `rgb(${rgb.map((c) => Math.round(c + (255 - c) * w)).join(",")})`;
  });
}

/** The colour mixed toward black. */
export function darkenStroke(baseStroke: string, mixTowardBlack: number): string {
  return deriveColor(baseStroke, (own) => {
    const rgb = parseCssRgb(own);
    return rgb ? `rgb(${rgb.map((c) => Math.round(c * (1 - mixTowardBlack))).join(",")})` : own;
  });
}

/**
 * The same hue and lightness with its HSL saturation scaled by `factor` (a companion series that
 * reads as the same class, one step quieter). Accepts `#rrggbb` and `rgb(r,g,b)`; anything else
 * comes back unchanged.
 */
export function desaturateStroke(baseStroke: string, factor = 0.6): string {
  return deriveColor(baseStroke, (own) => {
    const rgb = parseCssRgb(own);
    return rgb ? desaturated(rgb, factor) : own;
  });
}

function desaturated([r, g, b]: [number, number, number], factor: number): string {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  let hue = 0;
  let sat = 0;
  if (d > 0) {
    sat = d / (1 - Math.abs(2 * l - 1));
    if (max === rn) hue = ((gn - bn) / d) % 6;
    else if (max === gn) hue = (bn - rn) / d + 2;
    else hue = (rn - gn) / d + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  const scaled = Math.min(1, Math.max(0, sat * factor));
  return `hsl(${hue.toFixed(1)}, ${(scaled * 100).toFixed(1)}%, ${(l * 100).toFixed(1)}%)`;
}

function paletteAt(palette: readonly string[], index: number): string {
  const color = palette[index];
  if (color === undefined) throw new Error(`chartColors: no color at index ${index} of a ${palette.length}-color palette`);
  return color;
}

/** Fallback when `ChartColorPlan` is omitted (e.g. single-account detail). */
export const DEFAULT_LINE_COLORS = [
  seriesColor("cat-1", "#3b82f6"),
  seriesColor("cat-2", "#22c55e"),
  seriesColor("cat-3", "#a78bfa"),
  seriesColor("cat-4", "#eab308"),
  seriesColor("cat-5", "#ec4899"),
  seriesColor("cat-6", "#64748b"),
  seriesColor("cat-7", "#38bdf8"),
  seriesColor("cat-10", "#94a3b8"),
];

/**
 * Asset **class** tabs only (not the main dashboard): each account gets a clearly different hue.
 * Order follows `accounts_in_group` rows; the same map keys lines (dataKey) and the proportional-chart series (account_id).
 */
const GROUP_TAB_ACCOUNT_COLORS = [
  seriesColor("cat-1", "#60a5fa"),
  seriesColor("cat-2", "#34d399"),
  seriesColor("cat-4", "#fbbf24"),
  seriesColor("cat-5", "#f472b6"),
  seriesColor("cat-3", "#a78bfa"),
  seriesColor("cat-7", "#38bdf8"),
  seriesColor("cat-9", "#4ade80"),
  seriesColor("cat-8", "#fb923c"),
  seriesColor("cat-10", "#2dd4bf"),
  seriesColor("cat-6", "#e879f9"),
  seriesColor("cat-1", "#818cf8"),
  seriesColor("cat-2", "#fcd34d"),
  seriesColor("cat-4", "#f87171"),
  seriesColor("cat-5", "#c084fc"),
  seriesColor("cat-3", "#5eead4"),
  seriesColor("cat-7", "#f9a8d4"),
  seriesColor("cat-9", "#93c5fd"),
  seriesColor("cat-8", "#86efac"),
  seriesColor("cat-10", "#fde047"),
  seriesColor("cat-6", "#fda4af"),
];

/**
 * A bucket's colour on a surface that colours by slug and gets none from the server (the P/L and
 * deposits charts by bucket): its token over the default palette's, the colour a new install
 * stores for that group. Where the server sends a group's `color_rgb`, that one is painted.
 */
const BUCKET_STROKE: Record<string, string> = {
  real_estate: seriesColor("real-estate", defaultPaletteHex("real_estate")),
  retirement: seriesColor("retirement", defaultPaletteHex("retirement")),
  brokerage: seriesColor("brokerage", defaultPaletteHex("brokerage")),
  inversiones: seriesColor("invested", defaultPaletteHex("inversiones")),
  cash_eqs: seriesColor("cash", defaultPaletteHex("cash_eqs")),
  cash_savings: seriesColor("cash", defaultPaletteHex("cash_eqs")),
  crypto: seriesColor("crypto", defaultPaletteHex("brokerage_crypto")),
  liabilities: seriesColor("liabilities", defaultPaletteHex("liabilities")),
  /** Overview line keys (not always same string as allocation slug). */
  cash: seriesColor("cash", defaultPaletteHex("cash_eqs")),
  total_nw: seriesTotalColor("#e2e8f0"),
  /** Dashboard overview derived lines (see `getDashboardValuationTimeseries`). */
  invested: seriesColor("invested", defaultPaletteHex("inversiones")),
  /** Liabilities-tab synthetic lines */
  all_available: seriesColor("cash", defaultPaletteHex("liabilities_ref_disponible_total")),
  available: seriesColor("cat-1", defaultPaletteHex("liabilities_ref_disponible")),
};

function bucketStroke(slug: string): string {
  return BUCKET_STROKE[slug] ?? seriesColor("cat-7", "#38bdf8");
}

export function allocationBucketColor(groupSlug: string, colorRgb?: string | null): string {
  const fromDb = strokeFromAccountColorRgb(colorRgb ?? undefined);
  if (fromDb) return fromDb;
  return bucketStroke(groupSlug);
}

/**
 * Group-page valuation chart: the synthetic Total line (`__group_val_total`) and its aportes
 * companion (`__group_dep_total`) are white, so the group's own colour is left to its members and
 * the perf Δ total (which still reads `groupTabTotalStroke`).
 */
export const GROUP_TAB_TOTAL_LINE_STROKE = seriesTotalColor("#ffffff");

/** Stroke for synthetic group Total (perf Δ total line/bars) from nav `color_rgb`. */
export function groupTabTotalStroke(
  groupTotalColorRgb: string | null | undefined,
  fallbackSlug: string
): string {
  return chartStrokeFromRgbTriplet(
    groupTotalColorRgb,
    allocationBucketColor(fallbackSlug, groupTotalColorRgb)
  );
}

export type ChartColorPlan =
  | { kind: "default" }
  | { kind: "dashboard-overview" }
  | {
    kind: "group-tab";
    groupSlug: AssetGroupSlug;
    /** Brokerage tab: when `crypto`, BTC/ETH lines use the crypto palette (same as `/brokerage/crypto`). */
    brokerageSubgroup?: "acciones" | "mutual_funds" | "crypto";
    accounts: TimeseriesAccountLine[];
    /** Nav / portfolio group color for synthetic Total line (`__group_val_total`). */
    groupTotalColorRgb?: string | null;
  };

export type LineSeriesColorInput = {
  dataKey: string;
  name: string;
  colorIndex: number;
  /** Server `portfolio_groups` color (`r,g,b`) when provided. */
  color_rgb?: string;
  isDeposit?: boolean;
  /** Deposit companions: dataKey of the value series this aportes-acum. line belongs to. */
  depositFor?: string;
  /** Dashed overlay (e.g. the invested line, liquidity reference lines). */
  isReferenceOverlay?: boolean;
  /** Fainter dashed overlay (USD milestone lines on the home net-worth chart). */
  isFaintReference?: boolean;
  /** A reference level fixed in this currency (server `level_currency`, the USD milestones). */
  levelCurrency?: string;
};

export type ResolvedLineSeriesItem = LineSeriesColorInput & { stroke: string };

function isFintualRnBrokerageAccountName(name: string): boolean {
  const n = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
  if (n.includes("risky") && n.includes("norris")) return true;
  if (!n.includes("fintual") || n.includes("reserva")) return false;
  return n.includes("risky") || n.includes("norris") || /\brn\b/.test(n);
}

/** Each line's stroke. A chart's only contributions line is «invested»; among several, each keeps its account's hue. */
export function resolveLineSeriesColors(
  series: LineSeriesColorInput[],
  plan: ChartColorPlan | undefined
): ResolvedLineSeriesItem[] {
  if (!plan || plan.kind === "default") {
    const valueStrokeByColorIndex = new Map<number, string>();
    const loneDeposit = series.filter((s) => s.isDeposit).length === 1;
    return series.map((s) => {
      const fallback = DEFAULT_LINE_COLORS[s.colorIndex % DEFAULT_LINE_COLORS.length]!;
      if (!s.isDeposit) {
        const stroke = strokeFromAccountColorRgb(s.color_rgb) ?? fallback;
        valueStrokeByColorIndex.set(s.colorIndex, stroke);
        return { ...s, stroke };
      }
      const base =
        valueStrokeByColorIndex.get(s.colorIndex) ?? strokeFromAccountColorRgb(s.color_rgb) ?? fallback;
      const stroke = lightenStrokeForAccumulated(base);
      return { ...s, stroke: loneDeposit ? seriesColor("invested", stroke) : stroke };
    });
  }

  if (plan.kind === "dashboard-overview") {
    const milestoneStrokes = ["#94a3b8", "#78716c", "#a8a29e", "#71717a", "#64748b"].map((own) => seriesColor("neutral", own));
    let mi = 0;
    return series.map((s) => {
      if (s.levelCurrency != null) {
        const stroke = milestoneStrokes[mi % milestoneStrokes.length]!;
        mi += 1;
        return { ...s, stroke, isReferenceOverlay: true, isFaintReference: true };
      }
      return { ...s, stroke: strokeFromAccountColorRgb(s.color_rgb) ?? bucketStroke(s.dataKey) };
    });
  }

  if (plan.kind === "group-tab") {
    const colorSlug =
      plan.groupSlug === "brokerage" && plan.brokerageSubgroup === "crypto" ? "crypto" : plan.groupSlug;
    const { byDataKey } = buildGroupTabColorMaps(colorSlug, plan.accounts, plan.groupTotalColorRgb);
    return series.map((s) => {
      if (
        plan.groupSlug === "liabilities" &&
        (s.dataKey === "available" ||
          s.dataKey === "all_available" ||
          s.dataKey.startsWith("ref:"))
      ) {
        const stroke =
          strokeFromAccountColorRgb(s.color_rgb) ??
          BUCKET_STROKE[s.dataKey] ??
          bucketStroke(s.dataKey.includes("disponible_total") ? "all_available" : "available");
        return { ...s, stroke: s.isDeposit ? lightenStrokeForAccumulated(stroke) : stroke };
      }
      if (s.dataKey === GROUP_TAB_VAL_TOTAL) return { ...s, stroke: GROUP_TAB_TOTAL_LINE_STROKE };
      if (s.dataKey === GROUP_TAB_DEP_TOTAL) return { ...s, stroke: seriesColor("invested", GROUP_TAB_TOTAL_LINE_STROKE) };
      const base = byDataKey.get(s.dataKey) ?? paletteAt(DEFAULT_LINE_COLORS, s.colorIndex % DEFAULT_LINE_COLORS.length);
      return { ...s, stroke: s.isDeposit ? lightenStrokeForAccumulated(base) : base };
    });
  }

  return series.map((s, i) => ({
    ...s,
    stroke: paletteAt(DEFAULT_LINE_COLORS, i % DEFAULT_LINE_COLORS.length),
  }));
}

/** BTC line on brokerage crypto tab. */
const CRYPTO_TAB_BTC_MUSTARD = seriesColor("crypto", "#c9a227");
const CRYPTO_TAB_ETH_GREY_BLUE = seriesColor("cat-1", "#4f7fb8");

function normAccountLabel(name: string): string {
  return name.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

function isCryptoTabBtcAccountName(name: string): boolean {
  const n = normAccountLabel(name);
  return n.includes("bitcoin") || /\bbtc\b/.test(n);
}

function isCryptoTabEthAccountName(name: string): boolean {
  const n = normAccountLabel(name);
  if (n.includes("bitcoin") || /\bbtc\b/.test(n)) return false;
  if (n.includes("tether")) return false;
  if (n.includes("ethereum")) return true;
  if (n.includes("ether")) return true;
  return /\beth\b/.test(n) || n.trim() === "eth";
}

/** Liabilities tab: mortgage — deeper red-wine; “Tarjeta” uses the lighter companion. */
function isLiabilitiesMortgageAccountName(name: string): boolean {
  const n = normAccountLabel(name);
  return (
    n.includes("hipoteca") ||
    n.includes("mortgage") ||
    n.includes("total hoja") ||
    (n.includes("pasivos") && n.includes("total"))
  );
}

/**
 * Negative `account_id` on grouped charts → portfolio group slug (mirrors server
 * `SYNTHETIC_ACCOUNT_PORTFOLIO_GROUP_SLUG`).
 */
const SYNTHETIC_ACCOUNT_PORTFOLIO_GROUP_SLUG: Readonly<Record<number, string>> = {
  [-600]: "real_estate",
  [-201]: "brokerage_mutual_funds",
  [-202]: "brokerage_acciones",
  [-203]: "brokerage_crypto",
  [-601]: "brokerage",
  [-602]: "retirement",
  [-611]: "brokerage_mutual_funds",
  [-612]: "brokerage_acciones",
  [-613]: "brokerage_crypto",
  [-614]: "retirement_afp_afc",
  [-615]: "retirement_apv",
  [-701]: "retirement_afp_afc",
  [-702]: "retirement_apv",
  [-703]: "retirement_apv_a",
  [-704]: "retirement_apv_b",
  [-705]: "retirement_cl",
  [-706]: "retirement_us",
  [-707]: "retirement_us_401k",
  [-708]: "retirement_us_roth_ira",
  [-709]: "retirement_us_hsa",
  [-9101]: "retirement_afp_afc",
  [-9102]: "retirement_apv",
  [-9201]: "cash_savings",
};

/** Fallback stroke when `color_rgb` is not on the series (matches legend families). */
function syntheticPortfolioGroupStroke(portfolioGroupSlug: string): string {
  switch (portfolioGroupSlug) {
    case "brokerage_mutual_funds":
      return bucketStroke("brokerage");
    case "brokerage_acciones":
      return seriesColor("cat-7", "#34d399");
    case "brokerage_crypto":
      return bucketStroke("crypto");
    case "brokerage":
      return bucketStroke("brokerage");
    case "retirement":
      return bucketStroke("retirement");
    case "retirement_afp_afc":
      return seriesColor("retirement", "#16a34a");
    case "retirement_apv":
    case "retirement_apv_a":
      return seriesColor("cat-7", "#14532d");
    case "retirement_apv_b":
      return seriesColor("cat-4", "#15803d");
    default:
      return allocationBucketColor(portfolioGroupSlug as AssetGroupSlug);
  }
}

function isLiabilitiesCreditCardAccountName(name: string): boolean {
  const n = normAccountLabel(name);
  return (
    n.includes("tarjeta") ||
    n.includes("credit card") ||
    n.includes("worldmember") ||
    n.includes("santander")
  );
}

/** Minimal series identity for color maps (perf bars, legends — not necessarily valuation lines). */
export type ChartSeriesColorKey = Pick<
  TimeseriesAccountLine,
  "account_id" | "name" | "dataKey" | "depositDataKey" | "color_rgb"
>;

/** Line chart (dataKey) and proportional chart (account_id) use the same map on class tabs. */
export function buildGroupTabColorMaps(
  groupSlug: AssetGroupSlug | "crypto",
  accounts: ChartSeriesColorKey[],
  groupTotalColorRgb?: string | null
): { byDataKey: Map<string, string>; byAccountId: Map<number, string> } {
  const totalStroke = groupTabTotalStroke(groupTotalColorRgb, groupSlug);
  const byDataKey = new Map<string, string>();
  const byAccountId = new Map<number, string>();
  let hueIndex = 0;
  for (const a of accounts) {
    const fromDb = strokeFromAccountColorRgb("color_rgb" in a ? a.color_rgb : undefined);
    let stroke: string;
    const portfolioGroupSlug = SYNTHETIC_ACCOUNT_PORTFOLIO_GROUP_SLUG[a.account_id];
    if (fromDb) {
      stroke = fromDb;
      hueIndex += 1;
    } else if (portfolioGroupSlug) {
      stroke = syntheticPortfolioGroupStroke(portfolioGroupSlug);
      hueIndex += 1;
    } else if (a.account_id === -1) stroke = totalStroke;
    else if (a.account_id === -4) stroke = seriesColor("cat-8", "#fb7185");
    else if (groupSlug === "brokerage" && isFintualRnBrokerageAccountName(a.name)) {
      stroke = bucketStroke("brokerage");
      hueIndex += 1;
    } else if (groupSlug === "crypto" && isCryptoTabBtcAccountName(a.name)) {
      stroke = CRYPTO_TAB_BTC_MUSTARD;
      hueIndex += 1;
    } else if (groupSlug === "crypto" && isCryptoTabEthAccountName(a.name)) {
      stroke = CRYPTO_TAB_ETH_GREY_BLUE;
      hueIndex += 1;
    } else if (groupSlug === "liabilities" && isLiabilitiesMortgageAccountName(a.name)) {
      stroke = seriesColor("liabilities", "#4a1620");
      hueIndex += 1;
    } else if (groupSlug === "liabilities" && isLiabilitiesCreditCardAccountName(a.name)) {
      stroke = seriesColor("cat-8", "#8f3a47");
      hueIndex += 1;
    } else {
      stroke = GROUP_TAB_ACCOUNT_COLORS[hueIndex % GROUP_TAB_ACCOUNT_COLORS.length]!;
      hueIndex += 1;
    }
    byDataKey.set(a.dataKey, stroke);
    if (a.depositDataKey) byDataKey.set(a.depositDataKey, stroke);
    byAccountId.set(a.account_id, stroke);
  }
  return { byDataKey, byAccountId };
}

export function groupTabPieSliceFill(
  groupSlug: AssetGroupSlug | "crypto",
  maps: { byAccountId: Map<number, string> },
  accountId: number | undefined,
  opts?: { allocationBucketSlug?: AssetGroupSlug | "crypto" }
): string {
  if (accountId == null) return paletteAt(DEFAULT_LINE_COLORS, 0);
  const hit = maps.byAccountId.get(accountId);
  if (hit) return hit;
  return allocationBucketColor(opts?.allocationBucketSlug ?? groupSlug);
}
