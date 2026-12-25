import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { tryLogin } from "./login.js";

/**
 * www.uno.cl as the sign-in meets it, on a clock of its own: the button is drawn at once and opens the
 * form only when clicked after the page's script listens (`readyAt`), `drawMs` later.
 */
function site({ readyAt, drawMs = 500 }: { readyAt: number; drawMs?: number }) {
  let now = 0;
  let formAt = Infinity;
  const clicks: number[] = [];
  const typed: string[] = [];
  let enters = 0;
  const open = () => now >= formAt;
  const field = {
    first: () => field,
    count: async () => (open() ? 1 : 0),
    click: async () => {},
    getAttribute: async () => null,
    fill: async () => {},
    pressSequentially: async (text: string) => void typed.push(text),
    press: async () => void (enters += 1),
  };
  const button = {
    or: () => button,
    first: () => button,
    count: async () => 1,
    innerText: async () => "UNOnline",
    click: async () => {
      if (open()) throw new Error("clicked behind the open form");
      clicks.push(now);
      if (now >= readyAt) formAt = Math.min(formAt, now + drawMs);
    },
  };
  const page = {
    getByRole: () => button,
    frames: () => [{ locator: () => field }],
    context: () => ({ pages: () => [page] }),
    waitForTimeout: async (ms: number) => void (now += ms),
  };
  return { page: page as unknown as Page, clicks, typed, enters: () => enters };
}

describe("tryLogin", () => {
  it("clicks the button again when the first click came before the page listened", async () => {
    const s = site({ readyAt: 3_000 });
    let submits = 0;
    expect(await tryLogin(s.page, "11.111.111-1", "clave", () => (submits += 1))).toBe(true);
    expect(s.clicks).toEqual([0, 20_000]);
    expect(s.typed).toEqual(["11.111.111-1", "clave"]);
    expect([submits, s.enters()]).toEqual([1, 1]);
  });

  it("clicks once when the form opens, however slowly it is drawn", async () => {
    const s = site({ readyAt: 0, drawMs: 15_000 });
    expect(await tryLogin(s.page, "11.111.111-1", "clave")).toBe(true);
    expect(s.clicks).toHaveLength(1);
  });

  it("gives up, submitting nothing, on a button that never opens the form", async () => {
    const s = site({ readyAt: Infinity });
    expect(await tryLogin(s.page, "11.111.111-1", "clave")).toBe(false);
    expect(s.clicks).toHaveLength(3);
    expect(s.enters()).toBe(0);
  });
});
