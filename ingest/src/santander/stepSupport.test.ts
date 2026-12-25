import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { bodyText } from "./stepSupport.js";

const page = (allInnerTexts: () => Promise<string[]>) => ({ locator: () => ({ allInnerTexts }) }) as unknown as Page;

describe("a failure diagnostic's page text", () => {
  it("reads every body of the page", async () => {
    expect(await bodyText(page(async () => ["outer", "inner"]), "page")).toBe("outer\ninner");
  });

  it("says why it could not, and never throws or hangs", async () => {
    expect(await bodyText(page(async () => Promise.reject(new Error("frame detached\nmore"))), "page")).toBe("(page unreadable: frame detached)");
    expect(await bodyText(page(() => new Promise(() => undefined)), "page", 5)).toBe("(page unreadable: no answer within 5 ms)");
  });
});
