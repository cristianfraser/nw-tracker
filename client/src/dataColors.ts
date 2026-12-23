/**
 * Colours that come from the data: an entity's (`color_rgb`, which the user may have picked) and an
 * expense category's (`chart_color`). They are not the theme's, so no token names them; a theme
 * maps them all in this one place instead.
 *
 * A site paints `dataColor(c)`: `var(--data-<hex>, <the colour>)`, and one that draws a filled mark
 * (an area, a bar, a chip, a swatch) wraps it in `dataFill`. Nothing sets the properties, so the
 * colour is painted as it came, until a theme sets the trait `--data-colors: vga16`: then
 * `DataColorSheet` defines every colour painted so far in the 16 VGA colours, as a pair: `fill`,
 * and `line` for strokes and text. They differ where the bright colour fails as a line on white
 * (yellow, lime, cyan: under 3:1), which a fill carries inside its black outline.
 * Because the mapping is a stylesheet, no component (nor memo) has to know that the theme changed.
 *
 * The mapping keeps the hue: a colour goes to its own hue family's VGA colour, siblings of one
 * family are told apart by lightness (the family's dark or bright step), then by a neighbouring
 * family, never across the wheel. A red stays red and a gold stays gold.
 */

export type VgaPaint = { fill: string; line: string };

const paint = (fill: string, line = fill): VgaPaint => ({ fill, line });
const YELLOW = paint("#ffff00", "#808000");
const OLIVE = paint("#808000");

type Family = "red" | "orange" | "gold" | "green" | "cyan" | "blue" | "purple" | "magenta" | "grey";

/** Each hue family's VGA paints, the one a lone colour of the family gets first. */
const FAMILY_PAINTS: Record<Family, readonly VgaPaint[]> = {
  red: [paint("#ff0000"), paint("#800000")],
  // VGA has no orange or amber: olive reads nearest. The yellow is gold's alone.
  orange: [OLIVE],
  gold: [YELLOW, OLIVE],
  green: [paint("#008000"), paint("#00ff00", "#008000")],
  cyan: [paint("#008080"), paint("#00ffff", "#008080")],
  blue: [paint("#0000ff"), paint("#000080")],
  purple: [paint("#800080"), paint("#ff00ff")],
  magenta: [paint("#ff00ff"), paint("#800080")],
  grey: [paint("#808080"), paint("#c0c0c0", "#808080")],
};

/** Where a family's siblings go once its own steps are taken. A red, a gold and a grey go nowhere. */
const NEIGHBOURS: Record<Family, readonly Family[]> = {
  red: [],
  orange: [],
  gold: [],
  green: ["cyan"],
  cyan: ["green", "blue"],
  blue: ["cyan"],
  purple: ["magenta"],
  magenta: ["purple"],
  grey: [],
};

/**
 * The category catalogue's colours whose own hue step is already another category's: each takes a
 * VGA colour of its own, so that no two spending categories read alike.
 */
const OWN_STEP_TAKEN = new Map<string, VgaPaint>([
  // The additional card, orange beside the bills' orange.
  ["f97316", YELLOW],
  // The mortgage amortization, the bills' colour darkened.
  ["bf7b09", paint("#800000")],
  // Subscriptions, a violet beside the leisure's violet and the food's pink.
  ["8b5cf6", paint("#000080")],
]);

/** `r,g,b` or `#rrggbb` as `rrggbb`. */
export function dataColorHex(color: string): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (hex) return hex[1]!.toLowerCase();
  const parts = color.split(",").map((s) => Number(s.trim() || NaN));
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`data colour «${color}»: expected r,g,b or #rrggbb`);
  }
  return parts.map((n) => n.toString(16).padStart(2, "0")).join("");
}

type Look = { lightness: number; chroma: number; hue: number };

/** A colour in OKLCH. */
function lookOf(hex: string): Look {
  const channel = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [channel(0), channel(2), channel(4)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const okA = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return {
    lightness: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    chroma: Math.hypot(okA, okB),
    hue: (Math.atan2(okB, okA) * 180) / Math.PI + (okB < 0 ? 360 : 0),
  };
}

/** Chroma under this reads as grey; the slates of the cool side need more to read as a hue. */
const GREY_CHROMA = 0.038;
const COOL_GREY_CHROMA = 0.045;
/** A colour this light is a pale one, and takes its family's bright step. */
const PALE_LIGHTNESS = 0.8;
/** Each family's hues start here (OKLCH degrees); under the first it is magenta, past 325 too. */
const HUE_STARTS: readonly (readonly [number, Family])[] = [
  [8, "red"],
  [45, "orange"],
  [78, "gold"],
  [115, "green"],
  [165, "cyan"],
  [245, "blue"],
  [280, "purple"],
  [325, "magenta"],
];

function familyOf({ chroma, hue }: Look): Family {
  if (chroma < (hue >= 200 && hue < 290 ? COOL_GREY_CHROMA : GREY_CHROMA)) return "grey";
  return [...HUE_STARTS].reverse().find(([from]) => hue >= from)?.[1] ?? "magenta";
}

/** The family's paints in the order one colour takes them: a pale one the bright step first. */
function paintsFor(family: Family, look: Look): readonly VgaPaint[] {
  const paints = FAMILY_PAINTS[family];
  return family === "cyan" && look.lightness >= PALE_LIGHTNESS ? [...paints].reverse() : paints;
}

/** How light a fill is, to hand a family's two steps to its two siblings in their own order. */
const lightnessOf = (p: VgaPaint) => lookOf(p.fill.slice(1)).lightness;

/** A colour that is already one of the palette's stays it. */
const OWN_PAINTS = new Map(
  Object.values(FAMILY_PAINTS)
    .flat()
    .map((p) => [p.fill.slice(1), p] as const)
);

/**
 * Each colour's VGA paint. A list is the colours one chart shows side by side (a group's children,
 * the category catalogue), in their order. Its members of one hue family take that family's two
 * steps (the most saturated, when they are more), the darker the darker; a third takes a
 * neighbouring family's free step, else repeats one of its own that neither neighbour has. A colour keeps what an earlier list gave it, so it is the
 * same everywhere.
 */
export function assignVgaColors(lists: readonly (readonly string[])[]): Map<string, VgaPaint> {
  const out = new Map<string, VgaPaint>();
  for (const list of lists) {
    const members = [...new Set(list)];
    const looks = members.map(lookOf);
    const families = looks.map(familyOf);
    const given: (VgaPaint | undefined)[] = members.map((m) => out.get(m) ?? OWN_STEP_TAKEN.get(m) ?? OWN_PAINTS.get(m));
    const used = () => new Set(given.flatMap((p) => (p ? [p.fill] : [])));

    // Every family's own steps first, so that an overflow takes nobody's.
    for (const family of new Set(families)) {
      const waiting = members.flatMap((_, i) => (families[i] === family && !given[i] ? [i] : []));
      if (waiting.length === 0) continue;
      const taken = used();
      const steps = paintsFor(family, looks[waiting[0]!]!)
        .filter((p) => !taken.has(p.fill))
        .slice(0, waiting.length);
      // The most saturated claim the steps: a tan never takes the yellow before a gold.
      const winners = [...waiting].sort((a, b) => looks[b]!.chroma - looks[a]!.chroma).slice(0, steps.length);
      if (winners.length > 1) {
        steps.sort((a, b) => lightnessOf(a) - lightnessOf(b));
        winners.sort((a, b) => looks[a]!.lightness - looks[b]!.lightness);
      }
      winners.forEach((member, i) => {
        given[member] = steps[i];
      });
    }

    members.forEach((_, i) => {
      if (given[i]) return;
      const taken = used();
      const free = NEIGHBOURS[families[i]!].flatMap((f) => FAMILY_PAINTS[f]).find((p) => !taken.has(p.fill));
      const beside = new Set([given[i - 1]?.fill, given[i + 1]?.fill]);
      const own = paintsFor(families[i]!, looks[i]!);
      given[i] = free ?? own.find((p) => !beside.has(p.fill)) ?? own[0]!;
    });
    members.forEach((m, i) => out.set(m, given[i]!));
  }
  return out;
}

/**
 * The families known so far, by source, and the colours painted so far. Only the sheet reads them:
 * a colour is registered by being painted, and the sheet hears of it before the browser paints.
 */
const FAMILY_SOURCES = ["entities", "categories", "coverage"] as const;
const families = new Map<(typeof FAMILY_SOURCES)[number], readonly (readonly string[])[]>();
const painted = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
let queued = false;

/** After the current render, never inside it. */
function changed(): void {
  version += 1;
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    listeners.forEach((l) => l());
  });
}

export const dataColorStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  version: () => version,
};

/** The colours of `source` that are shown together, as `r,g,b` or `#rrggbb` (see {@link assignVgaColors}). */
export function setDataColorFamilies(source: (typeof FAMILY_SOURCES)[number], colors: readonly (readonly string[])[]): void {
  const next = colors.map((family) => family.map(dataColorHex));
  if (JSON.stringify(next) === JSON.stringify(families.get(source))) return;
  families.set(source, next);
  changed();
}

let lastCatalogue: { categories: unknown; colors: Map<string, string> } | null = null;

/** Each expense category's colour, by slug; the top-level categories are one family, then their subcategories. The same map for the same catalogue. */
export function categoryColorBySlug(
  categories: readonly { slug: string; chart_color: string; parent_slug: string | null }[]
): Map<string, string> {
  if (lastCatalogue?.categories !== categories) {
    if (categories.length > 0) {
      const level = (top: boolean) => categories.filter((c) => (c.parent_slug == null) === top).map((c) => c.chart_color);
      setDataColorFamilies("categories", [level(true), level(false)]);
    }
    lastCatalogue = { categories, colors: new Map(categories.map((c) => [c.slug, dataFill(dataColor(c.chart_color))])) };
  }
  return lastCatalogue.colors;
}

/** {@link dataColor}'s paint for a filled mark: the pair's fill. Any other colour comes back as it is. */
export function dataFill(css: string): string {
  return css.replace(/^var\(--data-(?!fill-)/, "var(--data-fill-");
}

/** A data colour (`r,g,b` or `#rrggbb`) as CSS; `own` is what is painted when no theme maps it. */
export function dataColor(color: string, own?: string): string {
  const hex = dataColorHex(color);
  if (!painted.has(hex)) {
    painted.add(hex);
    changed();
  }
  return `var(--data-${hex}, ${own ?? (color.startsWith("#") ? color : `rgb(${color})`)})`;
}

/** The mapping as a stylesheet: every family's colour and every painted one. */
export function vgaDataColorCss(): string {
  const known = FAMILY_SOURCES.flatMap((s) => families.get(s) ?? []);
  const map = assignVgaColors([...known, ...[...painted].map((c) => [c])]);
  return `:root{${[...map].map(([hex, p]) => `--data-${hex}:${p.line};--data-fill-${hex}:${p.fill}`).join(";")}}`;
}
