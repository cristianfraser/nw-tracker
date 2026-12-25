/** The display-unit request param, the refusal of an unsupported unit, `/api/currencies`. */
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrenciesResponse } from "nw-tracker-contracts/dto";
import {
  DisplayUnitNotSupportedError,
  DisplayUnitRequestError,
  parseDisplayUnit,
  requestDisplayUnit,
  roundToCurrency,
  sumInCurrency,
} from "./displayUnits.js";
import { registerMetaRoutes } from "./routes/meta.js";

describe("requestDisplayUnit", () => {
  const surface = "test surface";

  it("reads ?unit=, case-insensitively, defaulting to CLP", () => {
    expect(requestDisplayUnit({}, { surface })).toBe("clp");
    expect(requestDisplayUnit({ unit: "USD" }, { surface })).toBe("usd");
    expect(requestDisplayUnit({ unit: "eur" }, { surface })).toBe("eur");
  });

  it("refuses an unknown code and uf where the surface does not take it", () => {
    expect(() => requestDisplayUnit({ unit: "xyz" }, { surface })).toThrow(DisplayUnitRequestError);
    expect(() => parseDisplayUnit("uf", "clp")).toThrow(DisplayUnitRequestError);
    expect(parseDisplayUnit("uf", "clp", { allowUf: true })).toBe("uf");
  });

  it("refuses a unit the surface does not support yet, naming the surface", () => {
    expect(() => requestDisplayUnit({ unit: "eur" }, { surface, supported: ["clp", "usd"] })).toThrow(
      DisplayUnitNotSupportedError
    );
    expect(() => requestDisplayUnit({ unit: "eur" }, { surface, supported: ["clp", "usd"] })).toThrow(
      /test surface does not support display unit eur/
    );
    expect(requestDisplayUnit({ unit: "uf" }, { surface, allowUf: true, supported: ["clp", "usd", "uf"] })).toBe(
      "uf"
    );
  });
});

describe("GET /api/currencies", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    registerMetaRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it("lists the loaded currencies, core first, with symbol and minor digits", async () => {
    const res = await fetch(`${baseUrl}/api/currencies`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CurrenciesResponse;
    const byCode = new Map(body.currencies.map((c) => [c.code, c]));
    expect(byCode.get("clp")).toEqual({ code: "clp", symbol: "$", minor_digits: 0, display_digits: 0, symbol_after: false, tier: "core", display_unit: true });
    expect(byCode.get("usd")).toEqual({ code: "usd", symbol: "US$", minor_digits: 2, display_digits: 2, symbol_after: false, tier: "core", display_unit: true });
    expect(byCode.get("uf")).toEqual({ code: "uf", symbol: "UF", minor_digits: 4, display_digits: 2, symbol_after: true, tier: "index", display_unit: false });
    expect(byCode.get("eur")).toMatchObject({ code: "eur", minor_digits: 2, tier: "core", display_unit: true });
    const firstNonCore = body.currencies.findIndex((c) => c.tier !== "core");
    if (firstNonCore >= 0) expect(body.currencies.slice(firstNonCore).every((c) => c.tier !== "core")).toBe(true);
  });
});

describe("amounts to a currency's coin", () => {
  it("sumInCurrency rounds every step, so cents add up exactly", () => {
    expect(1643.28 + 37.1).not.toBe(1680.38);
    expect(sumInCurrency([1643.28, 37.1], "usd")).toBe(1680.38);
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(sumInCurrency([0.1, 0.2], "eur")).toBe(0.3);
    expect(sumInCurrency([19.99, 100.45, -120.44], "usd")).toBe(0);
    expect(sumInCurrency([], "usd")).toBe(0);
    // Pesos are integers: the sum is the plain sum.
    expect(sumInCurrency([1_234_567, -89, 3], "clp")).toBe(1_234_481);
  });

  it("roundToCurrency never answers −0", () => {
    expect(Object.is(roundToCurrency(120.44 - 120.34 - 0.1, "usd"), 0)).toBe(true);
    expect(Object.is(roundToCurrency(-0.4, "clp"), 0)).toBe(true);
  });
});
