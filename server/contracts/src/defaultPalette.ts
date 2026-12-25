/**
 * The colours a new install starts with: the one list the server stores from (when it creates a
 * group or an account) and the client's slug-coloured surfaces paint from. A stored colour is a
 * choice like any other afterwards (`color_rgb`, changed from the control panel).
 *
 * Keys are slugs of the net-worth tree (`portfolio_groups`, `liability_groups`) and of the asset
 * groups accounts hang from (`asset_groups`): a slug with no entry takes a shade of its nearest
 * ancestor's entry (`paletteShadeRgb`).
 *
 * The roots are the author's own colours. Two of them are too dark for a line on the dark theme
 * (under 3:1 on its surface) and are lightened in HSL, hue and saturation kept, only as far as 3:1:
 * liabilities from 143,24,24, brokerage from 36,36,191. Real estate is an orchid instead of the
 * author's violet, which was hard to tell from brokerage (CIEDE2000 7; 19 now).
 *
 * Every entry is read on the dark theme's background at 3:1 or more; Win95 draws stored colours
 * through its 16-colour mapping (client `dataColors.ts`), where the net-worth buckets land on
 * different colours. White is the totals' (`--series-total`: black on a light theme).
 */
export const DEFAULT_PALETTE_RGB: Readonly<Record<string, string>> = {
  net_worth: "255,255,255",
  // Light blue.
  cash_eqs: "160,218,232",
  // Red; the mortgage a lighter red, the cards pink.
  liabilities: "198,33,33",
  liabilities_mortgage: "248,113,113",
  liabilities__mortgage: "248,113,113",
  liabilities_credit_card: "244,114,182",
  liabilities__credit_card: "244,114,182",
  credit_cards: "244,114,182",
  cash_eqs_ref_credit_card: "244,114,182",
  // What is still free to spend, on the liabilities chart.
  liabilities_ref_disponible: "94,234,212",
  liabilities_ref_disponible_total: "45,212,191",
  // Orchid: 5:1 on the dark surface; on Win95's grey face it is drawn as its VGA purple.
  real_estate: "186,104,240",
  // Amber: the hub over brokerage and retirement, and the «invested» line.
  inversiones: "245,158,11",
  // Blue; crypto its own gold.
  brokerage: "83,83,223",
  brokerage_crypto: "234,179,8",
  // Green; a country split's groups by their own colours.
  retirement: "26,171,19",
  retirement_cl: "220,38,38",
  retirement_us: "37,99,235",
  retirement_us_401k: "59,130,246",
  retirement_us_roth_ira: "124,58,237",
  retirement_us_hsa: "13,148,136",
};

/** A node that stands for no money (a page, an «others» band): the neutral slate. */
export const DEFAULT_NEUTRAL_RGB = "148,163,184";

/** The palette's colour of a slug that has an entry (the client's own value under a series token). */
export function defaultPaletteHex(slug: string): string {
  const rgb = DEFAULT_PALETTE_RGB[slug];
  if (rgb === undefined) throw new Error(`default palette: no colour for «${slug}»`);
  return `#${rgb.split(",").map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The first slug in `slugs` with a palette entry: pass a node's own slug and then its ancestors',
 * nearest first. Null when none has (a page node, a tree of a test's own).
 */
export function defaultPaletteFamilySlug(slugs: readonly string[]): string | null {
  return slugs.find((slug) => DEFAULT_PALETTE_RGB[slug] !== undefined) ?? null;
}

/** The entry of `defaultPaletteFamilySlug(slugs)`. */
export function defaultPaletteFamilyRgb(slugs: readonly string[]): string | null {
  const slug = defaultPaletteFamilySlug(slugs);
  return slug === null ? null : (DEFAULT_PALETTE_RGB[slug] ?? null);
}

/**
 * HSL lightness levels a shade may take, in the order they are handed out. None is under 0.56: a
 * saturated blue or violet darker than that is lost on the dark background.
 */
const SHADE_LIGHTNESS = [0.66, 0.8, 0.58, 0.73, 0.87, 0.62] as const;
/** A shade stays this far in lightness from its base, so the two are told apart. */
const SHADE_MIN_LIGHTNESS_GAP = 0.03;
/** Neighbouring shades lean to either side of the base hue (degrees); each further round leans more and is quieter. */
const SHADE_HUE_STEP = 7;
const SHADE_ROUND_HUE_STEP = 24;
const SHADE_ROUND_SATURATION = 0.62;
/** The dark theme's surface (client `--surface`) and the least contrast a line keeps against it. */
const DARK_SURFACE_LUMINANCE = 0.0102;
const SHADE_MIN_CONTRAST = 3;

function relativeLuminance(rgb: string): number {
  const [r, g, b] = parseRgb(rgb).map((n) => {
    const v = n / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** A colour's WCAG contrast against the dark theme's surface. */
export function contrastOnDarkSurface(rgb: string): number {
  return (relativeLuminance(rgb) + 0.05) / (DARK_SURFACE_LUMINANCE + 0.05);
}

type Hsl = { h: number; s: number; l: number };

function parseRgb(rgb: string): [number, number, number] {
  const parts = rgb.split(",").map((s) => Number(s.trim() || NaN));
  const [r, g, b] = parts;
  if (parts.length !== 3 || r === undefined || g === undefined || b === undefined || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`default palette: «${rgb}» is not r,g,b`);
  }
  return [r, g, b];
}

function toHsl(rgb: string): Hsl {
  const [r, g, b] = parseRgb(rgb).map((n) => n / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

function fromHsl({ h, s, l }: Hsl): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const sector = Math.floor(h / 60) % 6;
  const [r, g, b] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ][sector] as [number, number, number];
  return [r, g, b].map((v) => Math.round((v + m) * 255)).join(",");
}

/**
 * The `n`-th shade of a colour: 0 is the colour itself, each next one the same hue family at
 * another lightness, leaning a little to one side of the hue. A pure function of its inputs, so the
 * same base and position give the same colour on every database. The base may be any colour a
 * person picked: a grey's first shades are greys, later ones faintly tinted.
 */
export function paletteShadeRgb(baseRgb: string, n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new Error(`default palette: shade ${n} of ${baseRgb}`);
  if (n === 0) return parseRgb(baseRgb).join(",");
  const base = toHsl(baseRgb);
  const levels = SHADE_LIGHTNESS.filter((l) => Math.abs(l - base.l) >= SHADE_MIN_LIGHTNESS_GAP);
  const index = (n - 1) % levels.length;
  const round = Math.floor((n - 1) / levels.length);
  const side = index % 2 === 0 ? 1 : -1;
  const lightness = levels[index];
  if (lightness === undefined) throw new Error(`default palette: no lightness level ${index}`);
  const lean = base.h + side * (SHADE_HUE_STEP + SHADE_ROUND_HUE_STEP * round);
  const shade: Hsl = {
    h: ((lean + 360) % 360 + (lean < -360 ? 360 : 0)) % 360,
    // A white or a grey has no hue to keep, until its lightness levels run out.
    s: base.s === 0 && round === 0 ? 0 : Math.max(0.3, Math.min(1, base.s) * SHADE_ROUND_SATURATION ** round),
    l: lightness,
  };
  // A blue or a violet is darker to the eye than its HSL lightness says: lift it until it reads.
  while (contrastOnDarkSurface(fromHsl(shade)) < SHADE_MIN_CONTRAST) shade.l += 0.02;
  return fromHsl(shade);
}
