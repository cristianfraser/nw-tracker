import { afterEach, describe, expect, it } from "vitest";
import {
  CURRENCY_NAMED_FLOW_TYPE_KEYS,
  FLOW_TYPE_NAME_KEYS,
  FLOW_TYPE_NAME_WORDS,
  flowTypeNameWords,
  type FlowTypeName,
} from "nw-tracker-contracts/dto/flowTypeNames";
import master from "./master.json";
import i18n, { flowTypeNameText } from "./index";

const types = (master as { flows: { types: { plain: object; named: object } } }).flows.types;

describe("flow-type names", () => {
  afterEach(async () => {
    await i18n.changeLanguage("es");
  });

  it("has the server's words for every key, in both languages", () => {
    expect(Object.keys(types.plain).sort()).toEqual([...FLOW_TYPE_NAME_KEYS].sort());
    expect(Object.keys(types.named).sort()).toEqual([...CURRENCY_NAMED_FLOW_TYPE_KEYS].sort());
    expect(types).toEqual(FLOW_TYPE_NAME_WORDS);
  });

  it("words a name in the UI language, as the server's search reads it", async () => {
    const names: FlowTypeName[] = [
      { key: "fx_exchange", currency: "USD", counter_currency: "CLP" },
      { key: "internal_transfer", currency: "EUR", counter_currency: null },
      { key: "deposit", currency: null, counter_currency: null },
      { key: "stock_sell", currency: null, counter_currency: null },
    ];
    for (const lang of ["es", "en"] as const) {
      await i18n.changeLanguage(lang);
      expect(names.map(flowTypeNameText)).toEqual(names.map((n) => flowTypeNameWords(n, lang)));
    }
    expect(flowTypeNameText(names[0]!)).toBe("Buy USD / Sell CLP");
  });
});
