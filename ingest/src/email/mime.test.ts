import { describe, expect, it } from "vitest";
import { decodedBodyLinks } from "./mime.js";

describe("decodedBodyLinks", () => {
  it("reads quoted and unquoted hrefs of the HTML part, quoted-printable and &amp; decoded, each once", () => {
    const source = Buffer.from(
      [
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        '<a href=3D"https://example.invalid/a?x=3D1&amp;y=3D2">A</a> <a href=3Dhttps://example.invalid/my_purchases/12=',
        "34/status class=3Dlink>B</a> <a href=3D'https://example.invalid/a?x=3D1&amp;y=3D2'>A again</a>",
      ].join("\r\n"),
      "latin1"
    );
    expect(decodedBodyLinks(source)).toEqual(["https://example.invalid/a?x=1&y=2", "https://example.invalid/my_purchases/1234/status"]);
  });
});
