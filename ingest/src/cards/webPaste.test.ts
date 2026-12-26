import { describe, expect, it } from "vitest";
import { cardPastedListingSchema } from "nw-tracker-contracts";
import { parseCardWebPaste, parseWebPasteText } from "./webPaste.js";

const SANTANDER = `20/05/2026 		ARAMCO 	-$2.150 		
19/05/2026 		JUMBO COSTANERA CENTER 	-$34.919 		
		MP*MICOCACOLA 	-$43.210 		
07/05/2026 		PAGO 		+$6.593.647`;

const BCI = `11/06/2026\tTOKU *METLIFE HIPOTE\t\t$1.258.815
11/06/2026\tENTEL HOGAR\t\t$23.229`;

describe("card web paste", () => {
  it("reads dated rows, and rows under a date that inherit it, signed as printed", () => {
    const { lines, errors } = parseWebPasteText(SANTANDER);
    expect(errors).toEqual([]);
    expect(lines.map((l) => [l.date, l.merchant, l.amount, l.currency])).toEqual([
      ["2026-05-20", "ARAMCO", -2150, "clp"],
      ["2026-05-19", "JUMBO COSTANERA CENTER", -34919, "clp"],
      ["2026-05-19", "MP*MICOCACOLA", -43210, "clp"],
      ["2026-05-07", "PAGO", 6593647, "clp"],
    ]);
  });

  it("reads BCI's positive charges", () => {
    const { lines, errors } = parseWebPasteText(BCI);
    expect(errors).toEqual([]);
    expect(lines.map((l) => [l.date, l.merchant, l.amount])).toEqual([
      ["2026-06-11", "TOKU *METLIFE HIPOTE", 1258815],
      ["2026-06-11", "ENTEL HOGAR", 23229],
    ]);
  });

  it("reads dollar amounts with Chilean decimals and their sign", () => {
    const { lines, errors } = parseWebPasteText("30/06/2026\tANTHROPIC* CLAU\t-USD95,40\n25/06/2026\tAPPLE.COM/BILL\t-US$1.234,50");
    expect(errors).toEqual([]);
    expect(lines.map((l) => [l.merchant, l.amount, l.currency])).toEqual([
      ["ANTHROPIC* CLAU", -95.40, "usd"],
      ["APPLE.COM/BILL", -1234.5, "usd"],
    ]);
  });

  it("reports a row it cannot read instead of guessing", () => {
    const { lines, errors } = parseWebPasteText("SHOP\t-$100\n19/05/2026\tSHOP\tabc");
    expect(lines).toEqual([]);
    expect(errors).toEqual(["Sin fecha para línea: SHOP\t-$100", "Monto inválido (abc): SHOP"]);
  });

  it("answers the parse request with a card.pasted_listing", () => {
    const result = parseCardWebPaste(Buffer.from(BCI, "utf8"));
    expect(result).toMatchObject({ kind: "card.pasted_listing", schema_version: 1 });
    expect(cardPastedListingSchema.parse(result.payload).lines).toHaveLength(2);
  });
});
