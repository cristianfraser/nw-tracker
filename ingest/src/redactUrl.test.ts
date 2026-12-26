import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { redactPath, redactUrl, redactUrlsIn, urlForLog, urlLabel } from "./redactUrl.js";

const cases = JSON.parse( // json-ok: the committed case file
  fs.readFileSync(new URL("../../server/contracts/data/urlRedactionCases.json", import.meta.url), "utf8")
) as { what: string; path: string; redacted: string }[];

const RUT = "11111111-1";
const BLOB = Buffer.from(`${RUT}|2030|inversiones|1890|0000001`).toString("base64");
const FILE = `https://bank.example.test/loan/document/v2/certificate/${BLOB}`;
const LIST = `https://bank.example.test/loan/document/v2/${RUT}/2030/inversiones/certificates`;

describe("URL redaction", () => {
  it.each(cases)("$what: $path", ({ path, redacted }) => {
    expect(redactPath(path)).toBe(redacted);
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
