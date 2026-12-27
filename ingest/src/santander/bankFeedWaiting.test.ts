import { describe, expect, it } from "vitest";
import { waitingFeedNotices } from "./bankFeedWaiting.js";

describe("waitingFeedNotices", () => {
  const notKnown = "no account declares ·0002";
  const of = (fetchedAt: string | null) => waitingFeedNotices("santander-checking-usd", { fetchedAt, notKnown }, "2037-03-10");

  it("says nothing while the document that creates the account may still come", () => {
    expect(waitingFeedNotices("santander-checking-usd", null, "2037-03-10")).toEqual([]);
    expect(of("2037-03-01T12:00:00.000Z")).toEqual([]);
  });

  it("is a notice of its feed once it waited past a month's documents, or when nothing says since when", () => {
    expect(of("2037-01-20T12:00:00.000Z")).toMatchObject([{ subject: "santander-checking-usd", text: expect.stringContaining("read on 2037-01-20") }]);
    expect(of(null)).toMatchObject([{ subject: "santander-checking-usd", text: expect.stringContaining(notKnown) }]);
  });
});
