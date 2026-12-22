/**
 * Every theme's figures stack (`--font-figures`) draws the characters of `figure-chars.json` with
 * a bundled face, digits and signs on one advance and separators on another, so figures align and
 * no local font draws one of them. Advances come from `figure-coverage.json`, which
 * `figure-coverage.py` writes from the font files; the CSS is read as it is now.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import formatSource from "../format.ts?raw";
import { APP_THEMES, type AppTheme } from "../themePreference";
import groups from "./figure-chars.json";
import manifestJson from "./figure-coverage.json";

type Face = { family: string; style: string; weight: string; file: string; unicodeRange: string };
type MeasuredFace = Face & { sha256: string; unitsPerEm: number; advances: Record<string, Record<string, number>> };
// The JSON import types every code point of every face on its own: read it as the maps it holds.
const manifest = manifestJson as unknown as Record<string, { stack: string[]; faces: MeasuredFace[] }>;

const STALE = "figure-coverage.json is stale: run `python client/src/fonts/figure-coverage.py` and commit it";
/** The weights figures are set in. */
const WEIGHTS = [400, 500, 600, 700];
const TOLERANCE = 0.001;

function css(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
}

function descriptor(block: string, name: string): string | undefined {
  return block.match(new RegExp(`(?<![\\w-])${name}\\s*:\\s*([^;]+);`))?.[1]?.replace(/\s+/g, " ").trim();
}

function required(block: string, name: string): string {
  const value = descriptor(block, name);
  if (value === undefined) throw new Error(`@font-face without ${name}: ${block}`);
  return value;
}

/** The `@font-face` rules of fonts.css that load a file, in declaration order. */
const bundledFaces: Face[] = [...css("../styles/fonts.css").matchAll(/@font-face\s*\{([^}]*)\}/g)].flatMap(([, block = ""]) => {
  const file = block.match(/url\(\s*"\.\.\/fonts\/([^"]+)"/)?.[1];
  if (!file) return [];
  return [
    {
      family: required(block, "font-family").replaceAll('"', ""),
      style: descriptor(block, "font-style") ?? "normal",
      weight: descriptor(block, "font-weight") ?? "400",
      file,
      unicodeRange: descriptor(block, "unicode-range") ?? "U+0-10FFFF",
    },
  ];
});

function figuresStack(theme: AppTheme): string[] {
  const path = theme === "default" ? "../styles/tokens.css" : `../styles/themes/${theme}.css`;
  const value = descriptor(css(path), "--font-figures");
  if (value === undefined) throw new Error(`theme ${theme} declares no --font-figures (${path})`);
  return value.split(",").map((family) => family.trim().replaceAll('"', ""));
}

function inRange(unicodeRange: string, codePoint: number): boolean {
  return unicodeRange.split(",").some((part) => {
    const [from = "", to = from] = part.trim().slice(2).split("-");
    return codePoint >= parseInt(from, 16) && codePoint <= parseInt(to, 16);
  });
}

/** CSS weight matching: the `font-weight` descriptor a family answers `desired` with. */
function matchedWeight(descriptors: string[], desired: number): string | undefined {
  const rank = (weight: string): number => {
    const [low = 0, high = low] = weight.split(" ").map(Number);
    if (desired >= low && desired <= high) return 0;
    if (desired >= 400 && desired <= 500) {
      if (low > desired && low <= 500) return low - desired;
      return high < desired ? 1000 + desired - high : 2000 + low - desired;
    }
    if (desired < 400) return high < desired ? desired - high : 1000 + low - desired;
    return low > desired ? low - desired : 1000 + desired - high;
  };
  return [...descriptors].sort((a, b) => rank(a) - rank(b))[0];
}

function advanceAt(face: MeasuredFace, hex: string, desired: number): number | undefined {
  const instances = face.advances.static ? ["static"] : Object.keys(face.advances);
  // A variable face: the measured instance of this weight, else the nearest one.
  const nearest = instances.sort((a, b) => Math.abs(Number(a) - desired) - Math.abs(Number(b) - desired))[0];
  const advance = nearest === undefined ? undefined : face.advances[nearest]?.[hex];
  return advance === undefined ? undefined : advance / face.unitsPerEm;
}

/**
 * The advance, in em, the theme draws a character with, as the browser picks it: the families in
 * order, each at its matched weight, its later faces first. A family with no file (a local font)
 * reached before a glyph is an error: it would draw differently on every machine.
 */
function resolve(theme: AppTheme, hex: string, weight: number): { family: string; ratio: number } | string {
  const codePoint = parseInt(hex.slice(2), 16);
  for (const family of figuresStack(theme)) {
    const faces = bundledFaces.filter((f) => f.family === family && f.style === "normal");
    if (faces.length === 0) return `no bundled face before the local «${family}»`;
    const matched = matchedWeight(faces.map((f) => f.weight), weight);
    for (const face of faces.filter((f) => f.weight === matched).reverse()) {
      if (!inRange(face.unicodeRange, codePoint)) continue;
      const measured = manifest[theme]?.faces.find((f) => f.file === face.file);
      if (!measured) return `${face.file} is not in the manifest (${STALE})`;
      const ratio = advanceAt(measured, hex, weight);
      if (ratio !== undefined) return { family, ratio };
    }
  }
  return "no font in the stack";
}

const label = (e: { codePoint: string; char: string }) => `${e.codePoint} «${e.char}»`;

describe("figure-coverage.json", () => {
  it("lists exactly the app's themes", () => {
    expect(Object.keys(manifest).sort(), STALE).toEqual([...APP_THEMES].sort());
  });

  it.each(APP_THEMES)("holds the current figures stack and faces of %s", (theme) => {
    const stack = figuresStack(theme);
    expect(manifest[theme]?.stack, STALE).toEqual(stack);
    const declared = stack.flatMap((family) => bundledFaces.filter((f) => f.family === family));
    const listed = manifest[theme]?.faces.map(({ family, style, weight, file, unicodeRange }) => ({ family, style, weight, file, unicodeRange }));
    expect(listed, STALE).toEqual(declared);
  });

  it("was measured from the font files as they are", () => {
    const changed = APP_THEMES.flatMap((theme) => manifest[theme]?.faces ?? [])
      .filter((face) => createHash("sha256").update(readFileSync(new URL(face.file, import.meta.url))).digest("hex") !== face.sha256)
      .map((face) => face.file);
    expect([...new Set(changed)], STALE).toEqual([]);
  });

  // Measured at the ends of the weight axis and at 400 / 700: no weight moves a figure's cell.
  it("finds every variable figures face on the same advances at every weight", () => {
    const listedForWidth = [...groups.digitWidth, ...groups.separatorWidth].map((e) => e.codePoint);
    const moved = APP_THEMES.flatMap((theme) => manifest[theme]?.faces ?? []).flatMap((face) =>
      listedForWidth
        .filter((hex) => new Set(Object.values(face.advances).map((instance) => instance[hex])).size > 1)
        .map((hex) => `${face.file} ${hex}`)
    );
    expect([...new Set(moved)]).toEqual([]);
  });
});

describe.each(APP_THEMES)("figures of the %s theme", (theme) => {
  it.each(WEIGHTS)("digits and signs share one advance, separators one no wider (weight %i)", (weight) => {
    const zero = resolve(theme, "U+0030", weight);
    if (typeof zero === "string") throw new Error(`U+0030: ${zero}`);
    const separator = resolve(theme, groups.separatorWidth[0]?.codePoint ?? "", weight);
    if (typeof separator === "string") throw new Error(`separator: ${separator}`);
    expect(separator.ratio).toBeLessThanOrEqual(zero.ratio + TOLERANCE);

    const wrong: string[] = [];
    for (const [entries, expected] of [
      [groups.digitWidth, zero.ratio],
      [groups.separatorWidth, separator.ratio],
    ] as const) {
      for (const entry of entries) {
        const got = resolve(theme, entry.codePoint, weight);
        if (typeof got === "string") wrong.push(`${label(entry)}: ${got}`);
        else if (Math.abs(got.ratio - expected) > TOLERANCE)
          wrong.push(`${label(entry)}: ${got.ratio.toFixed(3)} em in «${got.family}», expected ${expected.toFixed(3)} em`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each(WEIGHTS)("draws every other listed symbol with a bundled face (weight %i)", (weight) => {
    const missing = groups.present.flatMap((entry) => {
      const got = resolve(theme, entry.codePoint, weight);
      return typeof got === "string" ? [`${label(entry)}: ${got}`] : [];
    });
    expect(missing).toEqual([]);
  });
});

describe("figure-chars.json", () => {
  const listed = [...groups.digitWidth, ...groups.separatorWidth, ...groups.present];

  it("names each character by its code point, once", () => {
    for (const e of listed) expect(e.codePoint).toBe(`U+${(e.char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`);
    expect(new Set(listed.map((e) => e.codePoint)).size).toBe(listed.length);
  });

  it("holds every non-letter of the client's currency symbols", () => {
    const table = formatSource.match(/const CURRENCY_SYMBOLS[^{]*\{([^}]*)\}/)?.[1];
    const symbols = [...(table ?? "").matchAll(/:\s*"([^"]*)"/g)].map((m) => m[1] ?? "");
    expect(symbols.length).toBeGreaterThan(0);
    const chars = new Set(listed.map((e) => e.char));
    expect([...symbols.join("")].filter((c) => !/\p{L}/u.test(c) && !chars.has(c))).toEqual([]);
  });
});
