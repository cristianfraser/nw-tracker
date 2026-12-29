import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { fintualPublicAnswer, fintualSeriesOfReference } from "./documentReplayFintual.js";
import { FINTUAL_PUBLIC_SERIES_URL, parseFintualPublicSeries } from "./fintualGoalDiscovery.js";
import { FINTUAL_PUBLIC_SERIE_PRICE_URL, parseFintualPublicSeriePrices } from "./fintualPublicSeriePrice.js";

describe("Fintual's public endpoints in a document replay", () => {
  const source = new Database(":memory:");
  source.exec(`
    CREATE TABLE fintual_goals (public_serie INTEGER, fund_name TEXT, apv INTEGER, series_key TEXT);
    CREATE TABLE fund_unit_daily (series_key TEXT, day TEXT, unit_value REAL, note TEXT, cert_scratch INTEGER);
    INSERT INTO fintual_goals VALUES (901, 'Fondo Uno', 0, 'uno'), (902, 'Fondo Dos', 1, 'dos_a'), (902, 'Fondo Dos', 1, 'dos_b');
    INSERT INTO fund_unit_daily VALUES ('uno', '2030-01-01', 100.5, NULL, 0), ('uno', '2030-01-02', 101, 'carried', 0), ('uno', '2030-01-03', 102, NULL, 1), ('uno', '2030-01-04', 103, 'x', 0), ('dos_a', '2030-01-01', 7, NULL, 0);
  `);
  const series = fintualSeriesOfReference(source, (note) => note === "carried");

  it("answers the list and the published prices as the app reads them", () => {
    expect(parseFintualPublicSeries(fintualPublicAnswer(FINTUAL_PUBLIC_SERIES_URL, series)).map((s) => [s.id, s.fundName, s.apv])).toEqual([
      [901, "Fondo Uno", false],
      [902, "Fondo Dos", true],
    ]);
    const prices = (from: string) => parseFintualPublicSeriePrices(fintualPublicAnswer(`${FINTUAL_PUBLIC_SERIE_PRICE_URL}?fund_serie=901&start_date=${from}&end_date=2030-12-31`, series), 901);
    expect(prices("2030-01-01")).toEqual([{ day: "2030-01-01", valueClp: 100.5 }, { day: "2030-01-04", valueClp: 103 }]);
    expect(prices("2030-01-02")).toHaveLength(1);
  });

  it("leaves every other address to the walls", () => {
    expect(fintualPublicAnswer("https://example.com/api/managed_funds/serie", series)).toBeNull();
    expect(fintualPublicAnswer("https://inversiones.fintual.com/api/goals", series)).toBeNull();
  });
});
