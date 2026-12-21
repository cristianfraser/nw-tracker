/** Local Formulario 22 and Form 1040 (/tax-return page). */
import express from "express";
import { availableF22TaxYears, buildF22Payload, filedTaxYears } from "../f22/payload.js";
import { availableUsTaxYears } from "../us1040/draft.js";
import { filedF1040TaxYears } from "../us1040/filed.js";
import { buildF1040Payload } from "../us1040/payload.js";
import { buildUsEstateExposure, UsEstateIsinMissingError, UsEstateSecFactsMissingError } from "../usEstateExposure.js";
import { chileWallClockNow } from "../chileDate.js";
import { F1040_DEADLINE_MM_DD, F22_DEADLINE_MM_DD, openIncomeYear } from "../taxDefaultYear.js";
import { formatDj1929Csv } from "nw-tracker-contracts/formats/dj1929Csv";
import { buildF22Draft } from "../f22/draft.js";
import { buildDj1929, dj1929CsvRows } from "../dj1929/build.js";

export function registerTaxReturnRoutes(app: express.Express): void {
  app.get("/api/tax-return", (req, res) => {
    const years = availableF22TaxYears();
    const raw = req.query.tax_year;
    // Default: the return being prepared (the año tributario declares the previous calendar year).
    const filed = filedTaxYears();
    const open = openIncomeYear(chileWallClockNow().ymd, F22_DEADLINE_MM_DD, (income) => filed.includes(income + 1)) + 1;
    const taxYear = raw == null || raw === "" ? open : Number(raw);
    if (!years.includes(taxYear)) {
      res.status(400).json({ error: `tax_year must be one of ${years.join(", ")}` });
      return;
    }
    const payload = buildF22Payload(taxYear);
    // The año tributario declares the previous calendar year: the US tab is that year's 1040.
    const usTaxYear = availableUsTaxYears().includes(payload.income_year) ? payload.income_year : null;
    res.json({ ...payload, us_tax_year: usTaxYear });
  });

  app.get("/api/tax-return/us", (req, res) => {
    const years = availableUsTaxYears();
    if (years.length === 0) {
      res.status(404).json({ error: "no_us_tax_year" });
      return;
    }
    const raw = req.query.tax_year;
    // Default: the return being prepared.
    const filed = filedF1040TaxYears();
    const open = openIncomeYear(chileWallClockNow().ymd, F1040_DEADLINE_MM_DD, (y) => filed.includes(y) || !years.includes(y));
    const taxYear = raw == null || raw === "" ? open : Number(raw);
    if (!years.includes(taxYear)) {
      res.status(400).json({ error: `tax_year must be one of ${years.join(", ")}` });
      return;
    }
    res.json(buildF1040Payload(taxYear));
  });

  // The DJ 1929 is its own request: whatever it lacks never breaks the F22.
  const dj1929For = (req: express.Request, res: express.Response) => {
    const taxYear = Number(req.query.tax_year);
    if (!availableF22TaxYears().includes(taxYear)) {
      res.status(400).json({ error: "tax_year must be an año tributario the page offers" });
      return null;
    }
    const today = chileWallClockNow().ymd;
    return buildDj1929(buildF22Draft(taxYear, today), today);
  };

  app.get("/api/tax-return/dj1929", (req, res) => {
    const payload = dj1929For(req, res);
    if (payload) res.json(payload);
  });

  // The SII importer's file. Only for a closed year with rows: an open year's figures still move.
  app.get("/api/tax-return/dj1929.csv", (req, res) => {
    const payload = dj1929For(req, res);
    if (!payload) return;
    if (payload.status !== "built" || payload.provisional || payload.rows.length === 0) {
      const code = payload.status !== "built" ? (payload.reason ?? payload.status) : payload.provisional ? "provisional" : "no_rows";
      res.status(409).json({ error: `no DJ 1929 file for AT${payload.tax_year}: ${code}`, code });
      return;
    }
    res.setHeader("Content-Type", "text/csv; charset=us-ascii");
    res.setHeader("Content-Disposition", `attachment; filename="dj1929_AT${payload.tax_year}.csv"`);
    res.send(formatDj1929Csv(dj1929CsvRows(payload)));
  });

  // Its own request, so a held stock without an ISIN never breaks the F22 or the 1040.
  app.get("/api/tax/us-estate-exposure", (_req, res) => {
    try {
      res.json(buildUsEstateExposure());
    } catch (err) {
      if (err instanceof UsEstateIsinMissingError) {
        res.status(409).json({ error: err.message, code: "isin_missing", tickers: err.tickers });
        return;
      }
      if (err instanceof UsEstateSecFactsMissingError) {
        res.status(409).json({ error: err.message, code: "sec_facts_missing", tickers: err.tickers });
        return;
      }
      throw err;
    }
  });
}
