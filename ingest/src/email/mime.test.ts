import { describe, expect, it } from "vitest";
import { decodedBodyLinks, withoutAttachmentParts } from "./mime.js";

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

describe("a body stored whole", () => {
  it("keeps the text parts and drops an attachment's base64", () => {
    const raw = [
      "--b1", "Content-Type: multipart/alternative; boundary=\"b2\"", "", "--b2", "Content-Type: text/plain; charset=UTF-8", "", "Depositaste $1.234", "--b2",
      "Content-Type: text/html; charset=UTF-8", "", "<p>Depositaste $1.234</p>", "--b2--", "--b1", "Content-Type: application/pdf; name=\"a.pdf\"", "Content-Transfer-Encoding: base64", "",
      "JVBERi0xLjQK", "--b1--", "",
    ].join("\r\n");
    const kept = withoutAttachmentParts(raw);
    expect(kept).not.toContain("JVBERi0xLjQK");
    expect(kept.match(/Depositaste/g)).toHaveLength(2);
    expect(withoutAttachmentParts("Hola\n\n-- \nAna")).toBe("Hola\n\n-- \nAna");
  });
});
