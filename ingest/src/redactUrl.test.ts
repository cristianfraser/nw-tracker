import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { ENDPOINT } from "./santander/routes.js";
import { redactPath, redactUrl, redactUrlsIn, urlForLog, urlLabel } from "./redactUrl.js";

const cases = JSON.parse( // json-ok: the committed case file
  fs.readFileSync(new URL("../../server/contracts/data/urlRedactionCases.json", import.meta.url), "utf8")
) as { paths: { what: string; path: string; redacted: string }[]; texts: { what: string; text: string; redacted: string }[] };

const RUT = "11111111-1";
const BLOB = Buffer.from(`${RUT}|2030|inversiones|1890|0000001`).toString("base64");
const FILE = `https://bank.example.test/loan/document/v2/certificate/${BLOB}`;
const LIST = `https://bank.example.test/loan/document/v2/${RUT}/2030/inversiones/certificates`;

describe("URL redaction", () => {
  it.each(cases.paths)("$what: $path", ({ path, redacted }) => {
    expect(redactPath(path)).toBe(redacted);
  });

  it.each(cases.texts)("in a text, $what", ({ text, redacted }) => {
    expect(redactUrlsIn(text)).toBe(redacted);
    expect(redactUrlsIn(redacted)).toBe(redacted);
  });

  it("keeps no RUT in base64, whatever its digits and its alignment, and every endpoint the fetchers name", () => {
    for (let i = 0; i < 3_000; i++) {
      const digits = String(1_000_000 + ((i * 7_919_333) % 98_000_000));
      const dotted = digits.replace(/\B(?=(\d{3})+$)/g, ".");
      for (const rut of [digits, `${digits}-${i % 10}`, `${dotted}-K`]) {
        for (const lead of ["", "r", "id"]) {
          const blob = Buffer.from(lead + rut).toString("base64").replace(/=+$/, "");
          expect(redactPath(blob), rut).toBe("«id»");
        }
      }
    }
    for (const name of Object.values(ENDPOINT)) expect(redactPath(name)).toBe(name);
  });

  it("drops the query and any fragment but a route, and stays the same a second time", () => {
    const once = redactUrl(`https://bank.example.test/frame/${RUT}?rut=${RUT}#/private/${RUT}?x=1`);
    expect(once).toBe("https://bank.example.test/frame/«id»#/private/«id»");
    expect(redactUrl(once)).toBe(once);
    expect(redactUrl("https://bank.example.test/a#token=abc")).toBe("https://bank.example.test/a");
    expect(redactUrl(`data:text/plain,${RUT}`)).toBe("data:«id»");
  });

  it("redacts the addresses inside a message and leaves its punctuation", () => {
    expect(redactUrlsIn(`landed on ${LIST}?k=1. It failed (see ${FILE})`)).toBe(
      "landed on https://bank.example.test/loan/document/v2/«id»/2030/inversiones/certificates. " +
        "It failed (see https://bank.example.test/loan/document/v2/certificate/«id»)"
    );
  });

  it("names a request by its kind, else by its last name", () => {
    expect(urlLabel(FILE)).toBe("taxCertificateFile");
    expect(urlLabel(LIST)).toBe("certificates");
    expect(urlLabel(`https://api.example.test/v1/saldos/${RUT}`)).toBe("saldos-id");
    expect(urlLabel(`https://api.example.test/${RUT}`)).toBe("id");
    expect(urlForLog(FILE)).toBe("taxCertificateFile");
    expect(urlForLog(`https://api.example.test/v1/${RUT}?q=1`)).toBe("api.example.test/v1/«id»");
  });
});
