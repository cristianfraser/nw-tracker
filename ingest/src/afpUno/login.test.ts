import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { tryLogin } from "./login.js";

/**
 * www.uno.cl as the sign-in meets it, on a clock of its own: the button is drawn at once and opens the
 * form only when clicked after the page's script listens (`listensAt`), `drawMs` later. `marksAt` is when the
 * wait for the page's mark sees it, the same moment unless the site changed how it marks its elements.
 */
function site({ listensAt, marksAt = listensAt, drawMs = 500 }: { listensAt: number; marksAt?: number; drawMs?: number }) {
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
    click: async (opts?: { timeout?: number }) => {
      // Playwright holds a click back while something covers the button, then throws.
      if (now + 1 >= formAt - drawMs / 2) {
        now += opts?.timeout ?? 30_000;
        throw new Error("Timeout exceeded\nintercepts pointer events");
      }
      clicks.push(now);
      if (now >= listensAt) formAt = now + drawMs;
    },
  };
  const page = {
    getByRole: () => button,
    frames: () => [{ locator: () => field }],
    context: () => ({ pages: () => [page] }),
    waitForTimeout: async (ms: number) => void (now += ms),
    waitForFunction: async (_fn: unknown, _arg: unknown, { timeout }: { timeout: number }) => {
      if (marksAt > now + timeout) {
        now += timeout;
        throw Object.assign(new Error("Timeout"), { name: "TimeoutError" });
      }
      now = Math.max(now, marksAt);
    },
  };
  return { page: page as unknown as Page, clicks, typed, enters: () => enters };
}

describe("tryLogin", () => {
  it("clicks once the page listens, not when the button is drawn", async () => {
    const s = site({ listensAt: 3_000 });
    let submits = 0;
    expect(await tryLogin(s.page, "11.111.111-1", "clave", () => (submits += 1))).toBe(true);
    expect(s.clicks).toEqual([3_000]);
    expect(s.typed).toEqual(["11.111.111-1", "clave"]);
    expect([submits, s.enters()]).toEqual([1, 1]);
  });

  it("clicks again when a click opened nothing, and submits once", async () => {
    const s = site({ listensAt: 5_000, marksAt: 1_000 });
    expect(await tryLogin(s.page, "11.111.111-1", "clave")).toBe(true);
    expect(s.clicks).toEqual([1_000, 21_000]);
    expect(s.enters()).toBe(1);
  });

  it("clicks all the same on a page that never shows it listens", async () => {
    const s = site({ listensAt: 0, marksAt: Infinity });
    expect(await tryLogin(s.page, "11.111.111-1", "clave")).toBe(true);
    expect(s.clicks).toEqual([20_000]);
  });

  it("goes on with a form drawn so late that it covers the button from the second click", async () => {
    const s = site({ listensAt: 0, drawMs: 24_000 });
    expect(await tryLogin(s.page, "11.111.111-1", "clave")).toBe(true);
    expect(s.clicks).toEqual([0]);
  });

  it("gives up, submitting nothing, on a button that never opens the form", async () => {
    const s = site({ listensAt: Infinity, marksAt: 0 });
    expect(await tryLogin(s.page, "11.111.111-1", "clave")).toBe(false);
    expect(s.clicks).toHaveLength(3);
    expect(s.enters()).toBe(0);
  });
});
