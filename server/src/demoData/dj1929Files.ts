/**
 * The demo broker's DJ 1929 importer files (docs/dj1929-plan.md phase 6): each March the Chilean
 * broker mails its share of the owner's Sección B, and the generator stores it through the real
 * receiver (`applyBrokerDj1929File`), which holds it to the app's own rows.
 *
 * The broker computes from the same facts the app does — the units it holds on 31 December, each
 * sale's result, each dividend's gross and withholding — but converts on its own basis, the way
 * Fintual's files do: the first dólar observado of January (not the F22's 31-December one),
 * each dividend converted and rounded on its own. So the page shows an agreeing comparison with
 * its basis note («the broker's rate of <date>»). Its interest row (operación 11) names the payer
 * the generator declared (`declareDemoInterestPayers`) and sums each credit rounded on its own. Only closed resident years the app builds get a
 * file (a blocked year's comparison would have nothing to hold it to).
 */
import { createHash } from "node:crypto";
import { formatDj1929Csv, parseDj1929Csv, type Dj1929CsvRow } from "nw-tracker-contracts/formats/dj1929Csv";
import { applyBrokerDj1929File } from "../brokerDj1929FileApply.js";
import { db } from "../db.js";
import { dj1929AppRowsByBroker } from "../dj1929/build.js";
import { buildF22Draft } from "../f22/draft.js";
import { availableF22TaxYears } from "../f22/payload.js";
import { instrumentIssuer } from "../instrumentIssuers.js";
import { dj1929InterestPayer, interestPayerKey, setDj1929InterestPayer } from "../dj1929InterestPayers.js";
import { isForeignInterestPayerForChile } from "../f22/foreignIncome.js";
import { DEMO_US_BANK_ISSUER, loadAccountPayers } from "../taxFacts/payers.js";
import type { Ymd } from "./person.js";

const stmtFirstJanuaryRate = db.prepare(
  `SELECT date, clp_per_usd AS clp FROM fx_daily_bcentral WHERE date >= ? ORDER BY date LIMIT 1`
);

const stmtRedate = db.prepare(`UPDATE broker_dj1929_files SET received_at = ? WHERE broker = ? AND tax_year = ?`);

/** The broker's file rows for one year, from the app's rows at that broker; null when the app has none there. */
function brokerFileRows(broker: string, taxYear: number, today: Ymd): Dj1929CsvRow[] | null {
  const draft = buildF22Draft(taxYear, today);
  const app = dj1929AppRowsByBroker(draft, today);
  if (!app) return null;
  const rows = app.rows.get(broker) ?? [];
  const interest = app.interest.get(broker);
  if (rows.length === 0 && !interest) return null;
  const rate = stmtFirstJanuaryRate.get(`${draft.incomeYear + 1}-01-01`) as { date: string; clp: number } | undefined;
  if (!rate) throw new Error(`demo DJ 1929 AT${taxYear}: no dólar observado in January ${draft.incomeYear + 1}`);
  const out: Dj1929CsvRow[] = [];
  for (const r of rows) {
    if (r.units > 0 || r.gainsClp > 0 || r.lossesClp > 0) {
      let value = 0;
      if (r.units > 0) {
        const close = r.closes.find((c) => c.date === r.priceDate);
        if (!close) throw new Error(`demo DJ 1929 AT${taxYear}: ${r.ticker} has no close on ${String(r.priceDate)}`);
        value = Math.round(r.units * close.priceUsd * rate.clp);
      }
      out.push({ operation: 13, name: r.name, taxId: r.taxId, country: "US", valueDec31Clp: value, gainsClp: Math.round(r.gainsClp), lossesClp: Math.round(r.lossesClp) });
    }
  }
  for (const r of rows) {
    if (r.dividends.length === 0) continue;
    const issuer = instrumentIssuer(r.ticker);
    if (!issuer) throw new Error(`demo DJ 1929 AT${taxYear}: ${r.ticker} pays dividends and has no issuer (DEMO_TICKERS)`);
    out.push({
      operation: 10,
      name: r.name,
      taxId: r.taxId,
      country: "US",
      domicile: issuer.domicile,
      city: issuer.city,
      dividendsClp: r.dividends.reduce((s, d) => s + Math.round(d.grossUsd * rate.clp), 0),
      taxPaidClp: r.dividends.reduce((s, d) => s + Math.round(d.withholdingUsd * rate.clp), 0),
    });
  }
  if (interest) {
    out.push({
      operation: 11,
      name: interest.name,
      taxId: interest.taxId,
      country: interest.country,
      domicile: null,
      city: null,
      interestClp: interest.creditsUsd.reduce((s, usd) => s + Math.round(usd * rate.clp), 0),
      taxPaidClp: null,
    });
  }
  return out.length === 0 ? null : out;
}

/**
 * The demo's interest payers (`dj1929_interest_payers`), invented: a broker's swept dollars and a
 * US bank's accounts. A generator step, so the 1929 of a year with foreign interest builds.
 */
const DEMO_INTEREST_PAYERS: Readonly<Record<string, { name: string; taxId: string | null; country: string }>> = {
  "broker:racional": { name: "Demo Sweep Custodian LLC", taxId: "00-0000101", country: "US" },
  "broker:ibkr": { name: "Demo Broker Custody LLC", taxId: "00-0000102", country: "US" },
  [`bank:${DEMO_US_BANK_ISSUER}`]: { name: "Lonestar Demo Bank NA", taxId: null, country: "US" },
};

/** Declares a payer for every foreign interest payer behind the demo's accounts; throws on one the table lacks. */
export function declareDemoInterestPayers(): void {
  const keys = new Set<string>();
  for (const ps of loadAccountPayers().values()) for (const p of ps) if (isForeignInterestPayerForChile(p)) keys.add(interestPayerKey(p));
  for (const key of keys) {
    const fact = DEMO_INTEREST_PAYERS[key];
    if (!fact) throw new Error(`demo DJ 1929: no interest payer declared for ${key} (DEMO_INTEREST_PAYERS)`);
    if (dj1929InterestPayer(key) == null) setDj1929InterestPayer(key, fact);
  }
}

/**
 * Writes the broker's file for every closed resident year the app builds rows for at that broker,
 * through the receiver (the comparison settles there). The file round-trips through the importer's
 * format, so it is what `import:dj1929-broker-files` would send. Throws when one does not agree.
 */
export function writeDemoDj1929BrokerFiles(broker: "racional", today: Ymd): void {
  let written = 0;
  for (const taxYear of availableF22TaxYears(today)) {
    const rows = brokerFileRows(broker, taxYear, today);
    if (rows == null) continue;
    const csv = formatDj1929Csv(rows);
    const sha256 = createHash("sha256").update(csv, "latin1").digest("hex");
    const details = applyBrokerDj1929File({
      broker,
      tax_year: taxYear,
      file: { name: `dj1929-${broker}-AT${taxYear}.csv`, sha256 },
      rows: parseDj1929Csv(csv),
    });
    if (details.comparison !== "agrees") {
      throw new Error(`demo DJ 1929 AT${taxYear}: ${broker}'s file reads «${String(details.comparison)}» against the app's rows`);
    }
    // Received the way the mail arrives (late March of the año tributario), not on the generation day.
    stmtRedate.run(`${taxYear}-03-25T12:00:00.000Z`, broker, taxYear);
    written++;
  }
  // A person declared to have a broker's file whose every year is blocked or empty shows no comparison: a broken story.
  if (written === 0) throw new Error(`demo DJ 1929: ${broker} sends a file, but the app builds no rows at ${broker} in any closed resident year`);
  console.log(`demo: ${written} DJ 1929 file(s) from ${broker}, each agreeing with the app's rows`);
}
