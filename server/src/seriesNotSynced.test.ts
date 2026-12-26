/**
 * An install with no Banco Central data: the tables only it fills (the observado dollar and euro)
 * are empty, and before the first sync so are the UF and the UTM. The home page and the calendar
 * build without what is priced in UF and say so; a page that needs a series nobody loaded answers
 * 409 `series_not_synced`, never a 500. The rate tables are emptied for the file and restored after.
 */
import express from "express";
import type { AddressInfo } from "node:net";
import type { TaxReturnYearsResponse } from "nw-tracker-contracts/dto/taxReturn";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildCalendarPayloadFor } from "./calendar/calendarPayload.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { db } from "./db.js";
import { dollarObservadoOnOrBefore } from "./bcentralObservado.js";
import { availableF22TaxYears, buildF22Payload } from "./f22/payload.js";
import { registerTaxReturnRoutes } from "./routes/taxReturn.js";
import { rateSeriesSynced, SeriesNotSyncedError } from "./seriesNotSynced.js";
import { upsertUtmRows } from "./sbifSyncDb.js";
import { terminalErrorHandler } from "./terminalErrorHandler.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { ufProjector } from "./ufProjection.js";
import { buildUpcomingPayments } from "./upcomingPayments.js";
import { buildWealthPercentilePayload } from "./wealthPercentile.js";

const restoreTables = snapshotTables(["uf_daily", "utm_daily", "fx_daily_bcentral", "eur_daily", "rate_row_sources"]);
const TODAY = chileCalendarTodayYmd();
let upcomingWithUf: ReturnType<typeof buildUpcomingPayments>;

beforeAll(() => {
  upcomingWithUf = buildUpcomingPayments(TODAY, "clp");
  db.exec("DELETE FROM uf_daily; DELETE FROM utm_daily; DELETE FROM fx_daily_bcentral; DELETE FROM eur_daily; DELETE FROM rate_row_sources");
  clearAggregationCache();
});
afterAll(() => {
  restoreTables();
  clearAggregationCache();
});
afterEach(() => vi.restoreAllMocks());

const notSynced = (series: string) =>
  expect.objectContaining({ name: "Error", series }) as unknown as SeriesNotSyncedError;

describe("an install whose UF was never synced", () => {
  it("lists the upcoming payments that are not priced in UF and says the UF is missing", () => {
    expect(upcomingWithUf.uf_status).toBe("ok");
    const block = buildUpcomingPayments(TODAY, "clp");
    expect(block.uf_status).toBe("not_synced");
    // The synthetic person owes on cards only: nothing of theirs is priced in UF, so nothing is lost.
    expect(block.months).toEqual(upcomingWithUf.months);
  });

  it("builds the home page and the calendar", async () => {
    const bundle = await buildDashboardPageBundle("clp");
    expect(bundle.upcoming_payments.uf_status).toBe("not_synced");
    expect(buildCalendarPayloadFor("clp", TODAY.slice(0, 7), 2, TODAY).uf_status).toBe("not_synced");
  });

  it("a reader that does need the UF throws the not-synced state, not a bare error", () => {
    expect(rateSeriesSynced("uf")).toBe(false);
    expect(() => ufProjector()).toThrow(notSynced("uf"));
  });
});

describe("the pages that need a series nobody loaded", () => {
  const taxYear = () => availableF22TaxYears(TODAY)[0]!;

  it("the tax page's years and switch are served while the year's draft is refused", async () => {
    const app = express();
    registerTaxReturnRoutes(app);
    app.use(terminalErrorHandler);
    const server = app.listen(0);
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/tax-return`;
      const listed = (await (await fetch(`${base}/years`)).json()) as TaxReturnYearsResponse;
      expect(listed.years.map((y) => y.tax_year)).toEqual(availableF22TaxYears());
      expect(listed.years.map((y) => y.tax_year)).toContain(listed.default_tax_year);
      const draft = await fetch(base);
      expect(draft.status).toBe(409);
      expect(await draft.json()).toMatchObject({ code: "series_not_synced" });
    } finally {
      server.close();
    }
  });

  it("the tax return names the UTM, then, once the SII's UTM is in, Banco Central's observed dollar", () => {
    expect(() => buildF22Payload(taxYear())).toThrow(notSynced("utm"));
    upsertUtmRows([{ date: `${TODAY.slice(0, 7)}-01`, utmClp: 70000 }], false);
    expect(() => buildF22Payload(taxYear())).toThrow(notSynced("observado_usd"));
  });

  it("the wealth percentile names the observed dollar", () => {
    expect(() => buildWealthPercentilePayload("clp")).toThrow(notSynced("observado_usd"));
  });

  it("a day before a loaded series' first row is still a plain error", () => {
    db.prepare(`INSERT INTO fx_daily_bcentral (date, clp_per_usd) VALUES ('2020-01-02', 750)`).run();
    expect(() => dollarObservadoOnOrBefore("2019-12-31")).toThrow(/^No dólar observado on or before 2019-12-31$/);
    db.prepare(`DELETE FROM fx_daily_bcentral WHERE date = '2020-01-02'`).run();
  });

  it("answers 409 with the series, and is not recorded as a server error", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sent: { status?: number; body?: unknown } = {};
    const res = {
      headersSent: false,
      status(code: number) {
        sent.status = code;
        return this;
      },
      json(body: unknown) {
        sent.body = body;
        return this;
      },
    } as unknown as express.Response;
    const before = db.prepare(`SELECT COUNT(*) AS n FROM runtime_error_signatures`).get();
    terminalErrorHandler(new SeriesNotSyncedError("observado_usd"), { method: "GET" } as express.Request, res, () => {});
    expect(sent).toEqual({
      status: 409,
      body: {
        error: "No dólar observado stored yet — sync sbif_usd or sii_observado",
        code: "series_not_synced",
        series: "observado_usd",
      },
    });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM runtime_error_signatures`).get()).toEqual(before);
  });
});
