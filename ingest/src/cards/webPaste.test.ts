import { describe, expect, it } from "vitest";
import { cardPastedListingSchema } from "nw-tracker-contracts";
import { parseCardWebPaste, parseWebPasteText } from "./webPaste.js";

const SANTANDER = `21/05/2026 		PETROX 	-$2.150 		
18/05/2026 		JUMBO ESTACION CENTRAL 	-$34.919 		
		MP*MICOCACOLA 	-$43.210 		
07/05/2026 		PAGO 		+$6.593.647`;

const BCI = `12/06/2026\tTOKU *METLIFE HIPOTE\t\t$1.258.815
12/06/2026\tFIBRA HOGAR\t\t$23.229`;

describe("card web paste", () => {
  it("reads dated rows, and rows under a date that inherit it, signed as printed", () => {
    const { lines, errors } = parseWebPasteText(SANTANDER);
    expect(errors).toEqual([]);
    expect(lines.map((l) => [l.date, l.merchant, l.amount, l.currency])).toEqual([
      ["2026-05-21", "PETROX", -2150, "clp"],
      ["2026-05-18", "JUMBO ESTACION CENTRAL", -34919, "clp"],
      ["2026-05-18", "MP*MICOCACOLA", -43210, "clp"],
      ["2026-05-07", "PAGO", 6593647, "clp"],
    ]);
  });

  it("reads BCI's positive charges", () => {
    const { lines, errors } = parseWebPasteText(BCI);
    expect(errors).toEqual([]);
    expect(lines.map((l) => [l.date, l.merchant, l.amount])).toEqual([
      ["2026-06-12", "TOKU *METLIFE HIPOTE", 1258815],
      ["2026-06-12", "FIBRA HOGAR", 23229],
    ]);
  });

  it("reads dollar amounts with Chilean decimals and their sign", () => {
    const { lines, errors } = parseWebPasteText("30/06/2026\tNIMBUSLAB* PRIS\t-USD95,40\n25/06/2026\tAPPLE.COM/BILL\t-US$1.234,50");
    expect(errors).toEqual([]);
    expect(lines.map((l) => [l.merchant, l.amount, l.currency])).toEqual([
      ["NIMBUSLAB* PRIS", -95.40, "usd"],
      ["APPLE.COM/BILL", -1234.5, "usd"],
    ]);
  });

  it("reports a row it cannot read instead of guessing", () => {
    const { lines, errors } = parseWebPasteText("SHOP\t-$100\n18/05/2026\tSHOP\tabc");
    expect(lines).toEqual([]);
    expect(errors).toEqual(["Sin fecha para línea: SHOP\t-$100", "Monto inválido (abc): SHOP"]);
  });

  it("answers the parse request with a card.pasted_listing", () => {
    const result = parseCardWebPaste(Buffer.from(BCI, "utf8"));
    expect(result).toMatchObject({ kind: "card.pasted_listing", schema_version: 1 });
    expect(cardPastedListingSchema.parse(result.payload).lines).toHaveLength(2);
  });
});
