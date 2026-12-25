/**
 * An install with no Banco Central account has no euro rate: the euro is neither offered nor warmed,
 * and a request for it is a coded 409, not a 500. `eur_daily` is emptied for the file and restored.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { coreCurrencyCodes, currenciesPayload, displayUnitCodes, requestDisplayUnit, warmedDisplayUnits } from "./displayUnits.js";
import { createPropertyByHand } from "./realEstateSetup.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { terminalErrorHandler } from "./terminalErrorHandler.js";
import { snapshotTables } from "./test/snapshotTables.js";

const restoreTables = snapshotTables(["eur_daily", "rate_row_sources"]);
let server: Server;
let base: string;

beforeAll(async () => {
  db.exec("DELETE FROM eur_daily");
  clearAggregationCache();
  const app = express();
  registerDashboardRoutes(app);
  app.use(terminalErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  restoreTables();
  clearAggregationCache();
});

const offered = () => currenciesPayload().currencies.filter((c) => c.display_unit).map((c) => c.code);

describe("a core currency with no rates on file", () => {
  it("is not offered nor warmed, and stays a currency money can move in", () => {
    expect(offered()).toEqual(["clp", "usd"]);
    expect(displayUnitCodes()).toEqual(["clp", "usd"]);
    expect(warmedDisplayUnits()).toEqual(["clp", "usd"]);
    expect(coreCurrencyCodes()).toContain("eur");
  });

  it("asked for as a unit, is a 409 that names it, and the others are served", async () => {
    const res = await fetch(`${base}/api/dashboard/page-bundle?unit=eur`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "No rates on file for display unit eur", code: "unit_without_rates", unit: "eur" });
    expect(requestDisplayUnit({ unit: "usd" }, { surface: "vitest" })).toBe("usd");
    expect(requestDisplayUnit({}, { surface: "vitest" })).toBe("clp");
  });

  it("does not stand in the way of a property entered by hand", () => {
    class Undo extends Error {}
    const create = db.transaction(() => {
      createPropertyByHand({ name: "Vitest unit without rates", opened_on: chileCalendarTodayYmd(), appraisal: 90_000_000, appraisal_currency: "clp", loan: null });
      throw new Undo();
    });
    expect(create).toThrow(Undo);
  });

  it("is offered as soon as a rate is stored", () => {
    const today = chileCalendarTodayYmd();
    db.prepare(`INSERT INTO eur_daily (date, clp_per_eur) VALUES (?, 1000)`).run(today);
    try {
      expect(offered()).toEqual(["clp", "eur", "usd"]);
      expect(requestDisplayUnit({ unit: "eur" }, { surface: "vitest" })).toBe("eur");
    } finally {
      db.prepare(`DELETE FROM eur_daily WHERE date = ?`).run(today);
    }
  });
});
