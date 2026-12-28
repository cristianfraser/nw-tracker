import { describe, expect, it } from "vitest";
import { waitingFeedNotices } from "./bankFeedWaiting.js";

describe("waitingFeedNotices", () => {
  const notKnown = "no account declares ·0002";
  const of = (fetchedAt: string | null) => waitingFeedNotices("santander-checking-usd", { fetchedAt, notKnown }, "2037-03-10");

  it("says nothing while the document that creates the account may still come", () => {
    expect(waitingFeedNotices("santander-checking-usd", null, "2037-03-10")).toEqual([]);
    expect(of("2037-03-01T12:00:00.000Z")).toEqual([]);
  });

  it("is a notice from the day the document that covers its day is late, however old it is", () => {
    const on = (feed: "santander-cards" | "santander-checking-usd", today: string) => waitingFeedNotices(feed, { fetchedAt: "2037-01-20T12:00:00.000Z", notKnown }, today).length;
    expect(["2037-02-24", "2037-02-25", "2037-12-01"].map((today) => on("santander-checking-usd", today))).toEqual([0, 1, 1]);
    // The facturación open on 01-20 may close in February.
    expect(["2037-03-06", "2037-03-07", "2037-12-01"].map((today) => on("santander-cards", today))).toEqual([0, 1, 1]);
  });

  it("names its feed, and is a notice at once when nothing says since when", () => {
    expect(of("2037-01-20T12:00:00.000Z")).toMatchObject([{ subject: "santander-checking-usd", text: expect.stringContaining("read on 2037-01-20") }]);
    expect(of(null)).toMatchObject([{ subject: "santander-checking-usd", text: expect.stringContaining(notKnown) }]);
  });
});
