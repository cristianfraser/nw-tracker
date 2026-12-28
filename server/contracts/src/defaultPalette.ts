import { type Oklch, linearChannel, oklchToRgb, rgbToOklch } from "./oklch.js";

/**
 * The colours a new install starts with: the one list the server stores from (when it creates a
 * group or an account) and the client's slug-coloured surfaces paint from. A stored colour is a
 * choice like any other afterwards (`color_rgb`, changed from the control panel).
 *
 * Keys are slugs of the net-worth tree (`portfolio_groups`, `liability_groups`) and of the asset
 * groups accounts hang from (`asset_groups`): a slug with no entry gets a colour in harmony with its
 * bucket's (`harmonyColors`).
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
  // Green.
  retirement: "26,171,19",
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

/** The dark theme's surface (client `--surface`) and the least contrast a line keeps against it. */
const DARK_SURFACE_LUMINANCE = 0.0102;
const MIN_CONTRAST = 3;

function parseRgb(rgb: string): [number, number, number] {
  const parts = rgb.split(",").map((s) => Number(s.trim() || NaN));
  const [r, g, b] = parts;
  if (parts.length !== 3 || r === undefined || g === undefined || b === undefined || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`default palette: «${rgb}» is not r,g,b`);
  }
  return [r, g, b];
}

const lookOf = (rgb: string): Oklch => rgbToOklch(parseRgb(rgb));

/** A colour's WCAG contrast against the dark theme's surface. */
export function contrastOnDarkSurface(rgb: string): number {
  const [r, g, b] = parseRgb(rgb);
  const luminance = 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
  return (luminance + 0.05) / (DARK_SURFACE_LUMINANCE + 0.05);
}

/** How far apart two colours look (OKLab distance): under some 0.05 two thin lines are taken for one. */
export function colorDistance(a: string, b: string): number {
  const at = ({ lightness, chroma, hue }: Oklch) =>
    [lightness, chroma * Math.cos((hue * Math.PI) / 180), chroma * Math.sin((hue * Math.PI) / 180)] as const;
  const [x, y] = [at(lookOf(a)), at(lookOf(b))];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/** The colour of this look, lifted until it reads on the dark surface. */
function readable({ lightness, chroma, hue }: Oklch): string {
  for (let l = lightness; ; l += 0.005) {
    const rgb = oklchToRgb({ lightness: l, chroma, hue: ((hue % 360) + 360) % 360 }).join(",");
    if (contrastOnDarkSurface(rgb) >= MIN_CONTRAST) return rgb;
  }
}

/** The quiet tone of a group's colour, for the accounts of a crowded bucket that are not among its largest. */
export function mutedToneOf(groupRgb: string): string {
  const { chroma, hue } = lookOf(groupRgb);
  return readable({ lightness: 0.56, chroma: Math.min(0.055, chroma * 0.4), hue });
}

/** An account of a bucket to colour. `id` is its identity, the same on every install; `rgb` a colour it keeps, null to get one. */
export type HarmonyAccount = { id: string; rgb: string | null };
/** A group of a bucket: `rgb` a colour it keeps, null to get one, «follows» when it takes its largest member's and so names no hue. */
export type HarmonyGroup = { id: string; rgb: string | null | "follows"; accounts: readonly HarmonyAccount[]; groups: readonly HarmonyGroup[] };
export type HarmonyBucket = {
  id: string;
  rgb: string;
  accounts: readonly HarmonyAccount[];
  groups: readonly HarmonyGroup[];
  /** The other buckets' colours: nothing here comes near one. */
  foreign: readonly string[];
  /** The bucket holds positions, of which there can be dozens: it may take as many hues as it needs. */
  manyHues: boolean;
};

/** The least distance between two colours handed out, and from another bucket's colour. */
export const HARMONY_MIN_DISTANCE = 0.06;
/** What it may shrink to before a colour repeats, in a bucket that has run out of hues. */
export const HARMONY_CROWDED_DISTANCE = 0.03;
export const HARMONY_FOREIGN_DISTANCE = 0.07;
/** The distances tried in turn while the bucket has room. */
const ROOMY_DISTANCES = [0.12, 0.1, 0.08, HARMONY_MIN_DISTANCE] as const;
/** The least hue gap (degrees) from a hue the bucket has in use, and from another bucket's. */
const USED_HUE_GAP = 24;
const FOREIGN_HUE_GAP = 20;
const MAX_HUES = 14;
/** A row of positions up to this long is tones of its group's hue; a longer one takes this many tones of several hues. */
const ONE_HUE_ACCOUNTS = 6;
const TONES_PER_HUE = 3;
const HUES_AT_ONCE = 5;

/** A number of a text, the same on every install and in every browser (cyrb53). */
function hashOf(text: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

const byHash = <T extends { id: string }>(items: readonly T[]): T[] =>
  [...items].sort((x, y) => hashOf(x.id) - hashOf(y.id) || (x.id < y.id ? -1 : 1));

/**
 * One colour per identity: every (identity, colour) pair has a number of its own, and the lowest ones win. So the
 * set decides and never its order, and one identity more moves few of the others. A colour repeats only once all are taken.
 */
function dealColors(ids: readonly string[], colors: readonly string[]): Map<string, string> {
  const pairs = [...new Set(ids)].flatMap((id) => colors.map((rgb) => ({ id, rgb, rank: hashOf(`${id}#${rgb}`) })));
  pairs.sort((x, y) => x.rank - y.rank || (x.id < y.id ? -1 : 1));
  const dealt = new Map<string, string>();
  for (let left = pairs; left.length > 0; left = left.filter((p) => !dealt.has(p.id))) {
    const taken = new Set<string>();
    for (const { id, rgb } of left) {
      if (dealt.has(id) || taken.has(rgb)) continue;
      dealt.set(id, rgb);
      taken.add(rgb);
    }
  }
  return dealt;
}

/** Six tones of a colour, darkest first. Neighbours lean to opposite sides of its hue: lightness alone leaves two thin lines alike. */
function tonesOf(rgb: string): string[] {
  const { chroma, hue } = lookOf(rgb);
  return Array.from({ length: 6 }, (_, i) => readable({ lightness: 0.55 + i * 0.066, chroma, hue: hue + (i % 2 === 0 ? -9 : 9) }));
}

const hueGap = (a: number, b: number): number => Math.abs((((a - b + 540) % 360) + 360) % 360 - 180);

/** `rgb` turned to another hue, at a strength that stands beside it. */
function accentOf(rgb: string, hue: number): string {
  const { lightness, chroma } = lookOf(rgb);
  return readable({ lightness: Math.max(0.6, Math.min(0.76, lightness + 0.06)), chroma: Math.max(0.1, Math.min(0.17, chroma)), hue });
}

/**
 * The default colours of everything in a bucket, by id: its groups' and its accounts'.
 *
 * - A group keeps its bucket's hue or takes one in harmony with it (a neighbour, the complement, the
 *   complement's neighbours) that no other bucket is near; with none left it shares its parent's.
 * - The accounts of a group are tones of its colour. A long row of positions takes tones of further
 *   harmony hues too, so that twenty stocks are not twenty blues.
 * - A function of the sets of groups and accounts, never of their order: an install's documents
 *   arrive in any order. Colours to keep (`rgb`) are kept, and the ones handed out stay clear of them.
 *   So with every other colour given, one new account takes a free colour and moves no one.
 */
export function harmonyColors(bucket: HarmonyBucket): Map<string, string> {
  const out = new Map<string, string>([[bucket.id, bucket.rgb]]);
  const foreignHues = bucket.foreign.map((f) => lookOf(f).hue);
  const usedHues = [lookOf(bucket.rgb).hue];
  const taken: string[] = [];
  const farFrom = (rgb: string, others: readonly string[], least: number) => others.every((other) => colorDistance(rgb, other) >= least);
  const holds = (g: HarmonyGroup): boolean => g.accounts.length > 0 || g.groups.some(holds);

  const noteKept = (accounts: readonly HarmonyAccount[], groups: readonly HarmonyGroup[]): void => {
    for (const a of accounts) if (a.rgb !== null) taken.push(a.rgb);
    for (const g of groups) {
      if (g.rgb !== null && g.rgb !== "follows") usedHues.push(lookOf(g.rgb).hue);
      noteKept(g.accounts, g.groups);
    }
  };
  noteKept(bucket.accounts, bucket.groups);

  /** The next accent of `own` in harmony with it, else (`anyHue`) the clearest hue left on the wheel, or null when none is. */
  const nextAccent = (own: string, anyHue = bucket.manyHues): string | null => {
    if (usedHues.length >= MAX_HUES) return null;
    const { hue } = lookOf(own);
    const steps = bucket.manyHues ? [-30, 180, 30, 150, 210] : [-30, 30, -45, 45];
    const clear = (q: number) => farFrom(accentOf(own, q), bucket.foreign, HARMONY_FOREIGN_DISTANCE);
    let found = steps
      .map((step) => (hue + step + 360) % 360)
      .find((q) => usedHues.every((u) => hueGap(q, u) >= USED_HUE_GAP) && foreignHues.every((f) => hueGap(q, f) >= FOREIGN_HUE_GAP) && clear(q));
    if (found === undefined && anyHue) {
      let widest = 0;
      for (let q = 0; q < 360; q += 2) {
        const gap = Math.min(...usedHues.map((u) => hueGap(q, u)), ...foreignHues.map((f) => hueGap(q, f) + USED_HUE_GAP - FOREIGN_HUE_GAP));
        if (gap > widest && clear(q)) [found, widest] = [q, gap];
      }
    }
    if (found === undefined) return null;
    usedHues.push(found);
    return accentOf(own, found);
  };

  // The groups' colours, and the accounts of each colour.
  const pools = new Map<string, HarmonyAccount[]>();
  const visit = (own: string, accounts: readonly HarmonyAccount[], groups: readonly HarmonyGroup[]): void => {
    const followers: HarmonyGroup[] = [];
    const collect = (gs: readonly HarmonyGroup[]): HarmonyGroup[] =>
      gs.flatMap((g) => (g.rgb === "follows" ? (followers.push(g), collect(g.groups)) : [g]));
    const children = byHash(collect(groups));
    const direct = [...accounts, ...followers.flatMap((g) => g.accounts)];
    if (direct.length > 0) pools.set(own, [...(pools.get(own) ?? []), ...direct]);
    // Its first group keeps the parent's colour when no account of the parent's own has it.
    let ownIsFree = direct.length === 0 && children.every((g) => g.rgb !== own);
    for (const g of children) {
      let rgb = g.rgb as string | null;
      if (rgb === null) {
        rgb = own;
        if (holds(g) && !ownIsFree) rgb = nextAccent(own) ?? own;
        if (holds(g)) ownIsFree = false;
      }
      out.set(g.id, rgb);
    }
    for (const g of children) visit(out.get(g.id) ?? own, g.accounts, g.groups);
  };
  visit(bucket.rgb, bucket.accounts, bucket.groups);

  // The short rows first: they have one hue each, a long one can go around them.
  for (const [own, accounts] of [...pools].sort((x, y) => x[1].length - y[1].length)) {
    const pending = accounts.filter((a) => a.rgb === null);
    for (const a of accounts) if (a.rgb !== null) out.set(a.id, a.rgb);
    if (pending.length === 0) continue;
    const colors: string[] = [];
    /** Adds the colours this far from every other one, until there are enough. */
    const offer = (from: readonly string[], least: number) => {
      for (const rgb of from) {
        if (colors.length >= pending.length) return;
        if (farFrom(rgb, colors, least) && farFrom(rgb, taken, least) && farFrom(rgb, bucket.foreign, HARMONY_FOREIGN_DISTANCE)) colors.push(rgb);
      }
    };
    const hues = [tonesOf(own)];
    if (bucket.manyHues && accounts.length > ONE_HUE_ACCOUNTS) {
      while (hues.length < Math.min(HUES_AT_ONCE, Math.ceil(accounts.length / TONES_PER_HUE))) {
        const accent = nextAccent(own);
        if (accent === null) break;
        hues.push(tonesOf(accent));
      }
    }
    // The three far-apart tones of every hue first, the ones between only when those are spent.
    const far = hues.flatMap((tones) => tones.filter((_, i) => i % 2 === 0));
    for (const least of ROOMY_DISTANCES) {
      offer(far, least);
      offer(hues.flat(), least);
    }
    const addHues = (anyHue?: boolean) => {
      while (colors.length < pending.length) {
        const accent = nextAccent(own, anyHue);
        if (accent === null) break;
        hues.push(tonesOf(accent));
        offer(tonesOf(accent), HARMONY_MIN_DISTANCE);
      }
    };
    addHues();
    for (const least of [HARMONY_CROWDED_DISTANCE * 1.5, HARMONY_CROWDED_DISTANCE]) offer(hues.flat(), least);
    // A hue out of harmony rather than two accounts of one colour.
    addHues(true);
    const dealt = dealColors(pending.map((a) => a.id), colors.length > 0 ? colors : tonesOf(own));
    for (const [id, rgb] of dealt) {
      out.set(id, rgb);
      taken.push(rgb);
    }
  }
  return out;
}
