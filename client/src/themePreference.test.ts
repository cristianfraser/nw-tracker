import { describe, expect, it, vi } from "vitest";
import indexHtml from "../index.html?raw";
import { APP_THEMES, APP_THEME_LS_KEY } from "./themePreference";

const script = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1] ?? "")
  .find((body) => body.includes(APP_THEME_LS_KEY));

/** Runs index.html's pre-paint script against a storage and returns the attribute it set. */
function themeAtFirstPaint(getItem: (key: string) => string | null): string | undefined {
  if (!script) throw new Error("index.html has no theme script");
  const dataset: { theme?: string } = {};
  vi.stubGlobal("document", { documentElement: { dataset } });
  vi.stubGlobal("localStorage", { getItem });
  new Function(script)();
  return dataset.theme;
}

describe("the theme script of index.html", () => {
  it("knows the same themes as themePreference.ts", () => {
    const list = script?.match(/var themes = \[([^\]]*)\]/)?.[1];
    expect([...(list ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...APP_THEMES]);
  });

  it("sets a stored theme, and `default` for none, an unknown one or blocked storage", () => {
    for (const theme of APP_THEMES) expect(themeAtFirstPaint(() => theme)).toBe(theme);
    expect(themeAtFirstPaint(() => null)).toBe("default");
    expect(themeAtFirstPaint(() => "solarized")).toBe("default");
    expect(
      themeAtFirstPaint(() => {
        throw new Error("blocked");
      })
    ).toBe("default");
  });
});
