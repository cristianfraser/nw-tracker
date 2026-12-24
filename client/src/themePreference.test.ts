import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import indexHtml from "../index.html?raw";
import { APP_THEMES, APP_THEME_FONTS, APP_THEME_LS_KEY, loadThemeFonts, type AppTheme } from "./themePreference";

// Vitest serves a stylesheet import empty, so the file is read.
const fontsCss = readFileSync(new URL("./styles/fonts.css", import.meta.url), "utf8");

const script = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1] ?? "")
  .find((body) => body.includes(APP_THEME_LS_KEY));

/** index.html's font links: the theme each belongs to and its file name. */
const fontLinks = [...indexHtml.matchAll(/<link data-theme-font="([^"]+)"([^>]*)>/g)].map((m) => ({
  theme: m[1] ?? "",
  rel: /\brel=/.test(m[2] ?? ""),
  file: (m[2] ?? "").match(/href="\/src\/fonts\/([^"]+)"/)?.[1] ?? "",
}));

/** Runs index.html's pre-paint script against a storage; returns the attribute it set and the files it preloads. */
function firstPaint(getItem: (key: string) => string | null): { theme: string | undefined; preloaded: string[] } {
  if (!script) throw new Error("index.html has no theme script");
  const dataset: { theme?: string } = {};
  const links = fontLinks.map((link) => ({ ...link, rel: "" }));
  vi.stubGlobal("document", {
    documentElement: { dataset },
    querySelector: () => ({}),
    querySelectorAll: (selector: string) => links.filter((link) => selector === `link[data-theme-font="${link.theme}"]`),
  });
  vi.stubGlobal("getComputedStyle", () => ({ backgroundColor: "" }));
  vi.stubGlobal("localStorage", { getItem });
  new Function(script)();
  return { theme: dataset.theme, preloaded: links.filter((link) => link.rel === "preload").map((link) => link.file) };
}

const filesOf = (theme: AppTheme): string[] => fontLinks.filter((link) => link.theme === theme).map((link) => link.file);

describe("the theme script of index.html", () => {
  it("knows the same themes as themePreference.ts", () => {
    const list = script?.match(/var themes = \[([^\]]*)\]/)?.[1];
    expect([...(list ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...APP_THEMES]);
  });

  it("sets a stored theme, and `default` for none, an unknown one or blocked storage", () => {
    for (const theme of APP_THEMES) expect(firstPaint(() => theme).theme).toBe(theme);
    expect(firstPaint(() => null).theme).toBe("default");
    expect(firstPaint(() => "solarized").theme).toBe("default");
    expect(
      firstPaint(() => {
        throw new Error("blocked");
      }).theme
    ).toBe("default");
  });

  it("preloads the fonts of the theme it set and of no other", () => {
    for (const theme of APP_THEMES) expect(firstPaint(() => theme).preloaded).toEqual(filesOf(theme));
    expect(firstPaint(() => null).preloaded).toEqual(filesOf("default"));
  });
});

describe("the font links of index.html", () => {
  /** The files fonts.css gives a family. */
  const filesOfFamily = (family: string): string[] =>
    [...fontsCss.matchAll(/@font-face\s*\{([^}]*)\}/g)]
      .map((m) => m[1] ?? "")
      .filter((face) => face.includes(`font-family: "${family}";`))
      .map((face) => face.match(/url\("\.\.\/fonts\/([^"]+)"\)/)?.[1] ?? "");

  it("fetch nothing by themselves: a link gets its `rel` from the script", () => {
    expect(fontLinks.filter((link) => link.rel)).toEqual([]);
    expect(indexHtml).not.toMatch(/rel="preload"[^>]*as="font"|as="font"[^>]*rel="preload"/);
  });

  it("name, for every theme, files of the families the first render waits for", () => {
    for (const theme of APP_THEMES) {
      const families = [...new Set(APP_THEME_FONTS[theme].map((face) => face.match(/"([^"]+)"/)?.[1] ?? ""))];
      const files = filesOf(theme);
      expect(files.length).toBeGreaterThan(0);
      // Every family has a file, and every file is one of those families' faces.
      for (const family of families) expect(filesOfFamily(family).some((file) => files.includes(file))).toBe(true);
      const known = families.flatMap(filesOfFamily);
      for (const file of files) expect(known).toContain(file);
    }
    expect(fontLinks.every((link) => (APP_THEMES as readonly string[]).includes(link.theme))).toBe(true);
  });
});

describe("loadThemeFonts", () => {
  it("waits for the other faces after one fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] }); // the wait's own cap never fires
    const pending: (() => void)[] = [];
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockImplementation(() => new Promise<void>((resolve) => pending.push(resolve)));
    vi.stubGlobal("document", { fonts: { load } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let settled = false;
    const loading = loadThemeFonts("win95", 60_000).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    for (const resolve of pending) resolve();
    await loading;
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    vi.useRealTimers();
  });
});

/** A theme's stylesheet declarations: `default` is tokens.css, any other its file in themes/. */
function themeValue(theme: string, property: string): string {
  const file = theme === "default" ? "./styles/tokens.css" : `./styles/themes/${theme}.css`;
  const css = readFileSync(new URL(file, import.meta.url), "utf8");
  const value = css.match(new RegExp(`^\\s*${property}:\\s*([^;]+);`, "m"))?.[1];
  if (value === undefined) throw new Error(`${file} declares no ${property}`);
  const alias = value.match(/^var\((--[\w-]+)\)$/)?.[1];
  return alias ? themeValue(theme, alias) : value;
}

describe("the inline page colours of index.html", () => {
  it("are each theme's `--bg` and `color-scheme`", () => {
    for (const theme of APP_THEMES) {
      const rule = indexHtml.match(new RegExp(`:where\\(html\\[data-theme="${theme}"\\]\\) \\{([^}]*)\\}`))?.[1];
      expect(rule, theme).toContain(`background-color: ${themeValue(theme, "--bg")};`);
      expect(rule, theme).toContain(`color-scheme: ${themeValue(theme, "color-scheme")};`);
    }
    expect(indexHtml).toContain(`<meta name="theme-color" content="${themeValue("default", "--bg")}" />`);
  });
});
