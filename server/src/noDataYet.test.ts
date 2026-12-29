import express from "express";
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { foreignCashToClpAt } from "./foreignCashAccounts.js";
import { runFxConversionWarningScan } from "./fxConversionWarningScan.js";
import { NoDataYetError } from "./noDataYet.js";
import { buildProjectionsPayload, projectionParamsFromQuery } from "./projections.js";
import { terminalErrorHandler } from "./terminalErrorHandler.js";
import { buildWealthPercentilePayload } from "./wealthPercentile.js";

/** Runs `check` on the person's database without what `sql` deletes, and puts it back. */
function without(sql: string, check: () => void): void {
  const undo = new Error("undo");
  try {
    db.transaction(() => {
      db.exec(`PRAGMA defer_foreign_keys = ON; ${sql}`);
      clearAggregationCache();
      check();
      throw undo;
    })();
  } catch (err) {
    if (err !== undo) throw err;
  } finally {
    clearAggregationCache();
  }
}
const projections = () => buildProjectionsPayload("clp", projectionParamsFromQuery({}, "clp"));

describe("a page with nothing to work from yet", () => {
  it("answers 409 no_data_yet with its reason, not a 500", async () => {
    const app = express();
    app.get("/api/x", () => {
      throw new NoDataYetError("ledger");
    });
    app.use(terminalErrorHandler);
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no port");
      const res = await fetch(`http://127.0.0.1:${address.port}/api/x`);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "no_data_yet", reason: "ledger" });
    } finally {
      server.close();
    }
  });

  it("is what both pages say of an empty ledger", () => {
    without("DELETE FROM movements; DELETE FROM valuations", () => {
      expect(projections).toThrow(expect.objectContaining({ reason: "ledger" }));
      expect(() => buildWealthPercentilePayload("clp")).toThrow(expect.objectContaining({ reason: "ledger" }));
    });
  });

  it("an import before the first market sync names the missing dollar, not a balance it cannot value", () => {
    without("DELETE FROM fx_daily; DELETE FROM fx_daily_bid_ask; DELETE FROM fx_daily_bcentral; DELETE FROM uf_daily; DELETE FROM eur_daily; DELETE FROM equity_daily", () => {
      expect(projections).toThrow(expect.objectContaining({ reason: "dollar_rate" }));
      expect(() => buildWealthPercentilePayload("clp")).toThrow(expect.objectContaining({ series: "observado_usd" }));
    });
  });

  it("a dollar series that starts after the money it converts is still a plain error", () => {
    without("DELETE FROM fx_daily_bid_ask; DELETE FROM fx_daily WHERE date < (SELECT MAX(date) FROM fx_daily)", () => {
      const plain = expect.not.objectContaining({ reason: expect.anything() });
      expect(() => foreignCashToClpAt(1, "usd", "2015-01-05", "test")).toThrow(plain);
      expect(runFxConversionWarningScan).toThrow(plain);
    });
  });

  it("a hole in a loaded series is still a plain error", () => {
    without("DELETE FROM fx_daily_bcentral WHERE date < (SELECT MAX(date) FROM fx_daily_bcentral)", () => {
      expect(() => buildWealthPercentilePayload("clp")).toThrow(expect.not.objectContaining({ series: expect.anything() }));
    });
  });
});
