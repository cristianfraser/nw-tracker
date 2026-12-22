/**
 * Colours that come from the data: an entity's (`color_rgb`, which the user may have picked) and an
 * expense category's (`chart_color`). They are not the theme's, so no token names them; a theme
 * maps them all in this one place instead.
 *
 * A site paints `dataColor(c)`: `var(--data-<hex>, <the colour>)`. Nothing sets the property, so
 * the colour is painted as it came, until a theme sets the trait `--data-colors: vga16`: then
 * `DataColorSheet` defines every colour painted so far as its nearest of the 16 VGA colours.
 * Because the mapping is a stylesheet, no component (nor memo) has to know that the theme changed.
 */

/** The VGA colours a mark takes: no white, silver (the face), yellow, lime or cyan (under 3:1 on white), nor black (the totals'). */
export const VGA_DATA_COLORS = [
  "#800000",
  "#008000",
  "#808000",
  "#000080",
  "#800080",
  "#008080",
  "#808080",
  "#ff0000",
  "#0000ff",
  "#ff00ff",
] as const;
export type VgaDataColor = (typeof VGA_DATA_COLORS)[number];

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

type Look = { lightness: number; a: number; b: number };

/**
 * A colour as its lightness and its hue on the unit circle (OKLCH). Chroma only pulls a greyish
 * colour towards the centre, so a pale cyan is a cyan and a slate is a grey.
 */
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
  const chroma = Math.hypot(okA, okB);
  const pull = Math.min(1, Math.max(0, (chroma - GREY_CHROMA) / GREY_FADE)) / (chroma || 1);
  return { lightness: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, a: okA * pull, b: okB * pull };
}

/** Chroma up to here reads as grey, and is a full hue from this much more. */
const GREY_CHROMA = 0.035;
const GREY_FADE = 0.02;
/** Lightness separates the two steps of a hue (navy, blue), and matters less than the hue. */
const LIGHTNESS_WEIGHT = 0.5;
/** Added for a slot whose hue a sibling already has in its other step: beside a blue, a violet is purple and not navy. */
const HUE_TWIN_COST = 0.4;
/** Over any distance: a slot is used again only when every one is taken, and never beside itself. */
const USED_COST = 20;
const NEIGHBOUR_COST = 10;

const SLOT_LOOKS = VGA_DATA_COLORS.map((c) => lookOf(c.slice(1)));
const HUE_TWINS: Partial<Record<VgaDataColor, VgaDataColor>> = {
  "#800000": "#ff0000",
  "#ff0000": "#800000",
  "#000080": "#0000ff",
  "#0000ff": "#000080",
  "#800080": "#ff00ff",
  "#ff00ff": "#800080",
};

/** Squared, so that a palette too small for everybody costs each a little and nobody a lot. */
function mismatch(x: Look, y: Look): number {
  return (x.a - y.a) ** 2 + (x.b - y.b) ** 2 + (LIGHTNESS_WEIGHT * (x.lightness - y.lightness)) ** 2;
}

/** What giving `slot` to member `i` costs beside the slots its siblings have. */
function costAt(looks: readonly Look[], slots: readonly (number | null)[], i: number, slot: number): number {
  let cost = mismatch(looks[i]!, SLOT_LOOKS[slot]!);
  const twin = HUE_TWINS[VGA_DATA_COLORS[slot]!];
  slots.forEach((other, j) => {
    if (other == null || j === i) return;
    if (other === slot) cost += USED_COST + (Math.abs(i - j) === 1 ? NEIGHBOUR_COST : 0);
    else if (VGA_DATA_COLORS[other] === twin) cost += HUE_TWIN_COST;
  });
  return cost;
}

/**
 * Each colour's VGA colour. A family is the colours one chart shows side by side (a group's
 * children, the category catalogue), in their order: its members get different colours while the
 * ten last, and past ten no two neighbours share one. A colour keeps what an earlier family gave
 * it, so it is the same everywhere; ties go to the earlier member, then to the earlier slot. A
 * family of one gets the nearest.
 */
export function assignVgaColors(families: readonly (readonly string[])[]): Map<string, VgaDataColor> {
  const out = new Map<string, VgaDataColor>();
  for (const family of families) {
    const members = [...new Set(family)];
    const looks = members.map(lookOf);
    const slots = members.map((m) => {
      const had = out.get(m);
      return had ? VGA_DATA_COLORS.indexOf(had) : null;
    });
    const free = members.flatMap((_, i) => (slots[i] == null ? [i] : []));

    // The closest match first.
    for (let left = [...free]; left.length > 0; ) {
      let best = { cost: Infinity, member: -1, slot: -1 };
      for (const member of left) {
        VGA_DATA_COLORS.forEach((_, slot) => {
          const cost = costAt(looks, slots, member, slot);
          if (cost < best.cost) best = { cost, member, slot };
        });
      }
      slots[best.member] = best.slot;
      left = left.filter((i) => i !== best.member);
    }

    // Then two trade while that brings the pair nearer: the last to choose got what was left.
    const pairCost = (a: number, b: number) => costAt(looks, slots, a, slots[a]!) + costAt(looks, slots, b, slots[b]!);
    const trade = (a: number, b: number) => {
      const held = slots[a]!;
      slots[a] = slots[b]!;
      slots[b] = held;
    };
    for (let traded = true; traded; ) {
      traded = false;
      for (const a of free) {
        for (const b of free) {
          if (b <= a || slots[a] === slots[b]) continue;
          const before = pairCost(a, b);
          trade(a, b);
          if (pairCost(a, b) < before - 1e-9) traded = true;
          else trade(a, b);
        }
      }
    }
    members.forEach((m, i) => out.set(m, VGA_DATA_COLORS[slots[i]!]!));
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
    lastCatalogue = { categories, colors: new Map(categories.map((c) => [c.slug, dataColor(c.chart_color)])) };
  }
  return lastCatalogue.colors;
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
  return `:root{${[...map].map(([hex, vga]) => `--data-${hex}:${vga}`).join(";")}}`;
}
