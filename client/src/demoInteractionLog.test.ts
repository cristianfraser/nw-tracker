import { expect, it } from "vitest";
import { linkControlName } from "./demoInteractionLog";

it("names a link by where it goes, without its query or the address it writes to", () => {
  const origin = "https://demo.test";
  expect(linkControlName("/account/12?unit=usd#top", origin)).toBe("link:/account/12");
  expect(linkControlName("https://example.com/a/b?c=1", origin)).toBe("out:example.com");
  expect(linkControlName("mailto:someone@example.com", origin)).toBe("mailto");
  expect(linkControlName("/a page", origin)).toBe("link");
});
