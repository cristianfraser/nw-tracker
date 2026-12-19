/**
 * The app's DJ 1929 held to a broker's own file (docs/dj1929-plan.md phase 5). Pure.
 *
 * A broker's file states only its own share of the owner's Sección B, in pesos, converted and
 * priced by the broker's own choice: Fintual converts every figure at ONE observado (the first one
 * after 31 December, not the one the app reads as «vigente al término del ejercicio», plan open
 * question 1) and values its positions at a close of its choosing (the 30 December close in
 * AT2026, the 31st in AT2025). Comparing those pesos to the app's row by row would differ every
 * year for a reason that is no error. So the comparison first finds the basis the broker used —
 * the stored observado and the close day that reproduce its figures from the app's own dollars —
 * names it (`rate`, `price_date`, when not the app's), and only then compares at that basis:
 *
 * - **Value on 31 December:** units × the close of the basis day × the basis rate, rounded, within
 *   1 peso plus what 0,00001 of a share is worth (a broker's share count can differ from the
 *   ledger's in the sixth decimal after a reinvested dividend: Fintual's AT2025 and AT2026 files
 *   imply 4 and 2 millionths of a share fewer and more, 3 and 2 pesos).
 * - **Dividends and withholding:** each dividend × the basis rate, rounded, then summed (the
 *   broker rounds per dividend, the app sums dollars first), within 1 peso per dividend.
 * - **Gains and losses:** pesos under the F22's default frame, compared as they are (the frame is
 *   the law's, not a broker's rate), within 1 peso.
 * - **Interest** (operación 11): the broker's interest rows summed against the app's interest at
 *   that broker (payer `broker:<slug>`), each credit × the basis rate, rounded, then summed, within
 *   1 peso per credit. Matched by operation, never by tax id: the app's payer and the broker's
 *   name for it may differ (Racional prints the instrument, «SWEEP/cash»). Interest plays no part
 *   in finding the basis.
 * - **One-sided rows** (a security the app has at that broker and the file does not list, or the
 *   reverse) are differences.
 *
 * The basis is searched over the stored observados near the year end, the app's own first, and
 * the closes of the last days of the year, the app's own day first: the first pair that
 * reproduces every dividend row and every held value wins. With no pair, dividends alone may fix
 * the rate; else the app's basis is used and the figures differ. A basis other than the app's is
 * a note, never a difference.
 */
import type { Dj1929CsvRow } from "nw-tracker-contracts/formats/dj1929Csv";
import type { Dj1929BrokerComparison, Dj1929BrokerField, Dj1929BrokerRow } from "nw-tracker-contracts/dto/taxReturn";

/** A stored observado: its date and pesos per dollar. */
export type Dj1929Rate = { date: string; clp: number };

/** One security as the app holds it at one broker, in the units the comparison re-prices. */
export type Dj1929BrokerAppRow = {
  ticker: string;
  name: string;
  taxId: string;
  /** Units held at this broker on the valuation day (0 when sold out). */
  units: number;
  /** The close the app values at (null when nothing is held). */
  priceDate: string | null;
  /** The security's as-traded dollar closes on the last days of the year, by day (the app's included). */
  closes: readonly { date: string; priceUsd: number }[];
  gainsClp: number;
  lossesClp: number;
  /** Each dividend this broker paid on the security, in dollars. */
  dividends: readonly { grossUsd: number; withholdingUsd: number }[];
};

/** The app's interest at one broker: its payer fact and each credit in dollars. */
export type Dj1929BrokerAppInterest = { name: string; taxId: string | null; country: string; creditsUsd: readonly number[] };

export type Dj1929StoredFile = { broker: string; fileName: string; receivedAt: string; rows: readonly Dj1929CsvRow[] };

const PESO_TOL = 1;
/** The share count a broker may differ from the ledger by (see the value rule above). */
const SHARE_TOL = 1e-5;

type Basis = { rate: Dj1929Rate; priceDate: string | null };

const roundedDividends = (row: Dj1929BrokerAppRow, rate: number, pick: (d: { grossUsd: number; withholdingUsd: number }) => number) =>
  row.dividends.reduce((s, d) => s + Math.round(pick(d) * rate), 0);

function closeOn(row: Dj1929BrokerAppRow, date: string | null): number | null {
  if (row.units === 0) return 0;
  if (date == null) return null;
  const c = row.closes.find((x) => x.date === date);
  return c ? c.priceUsd : null;
}

function valueTol(row: Dj1929BrokerAppRow, basis: Basis): number {
  const close = closeOn(row, basis.priceDate) ?? 0;
  return PESO_TOL + SHARE_TOL * close * basis.rate.clp;
}

function valueAt(row: Dj1929BrokerAppRow, basis: Basis): number | null {
  const close = closeOn(row, basis.priceDate);
  return close == null ? null : Math.round(row.units * close * basis.rate.clp);
}

type Pair = { app: Dj1929BrokerAppRow | null; asset: Extract<Dj1929CsvRow, { operation: 13 }> | null; dividend: Extract<Dj1929CsvRow, { operation: 10 }> | null };

function dividendsFit(pairs: readonly Pair[], rate: number): boolean {
  return pairs.every((p) => {
    if (p.dividend == null || p.app == null) return true;
    const tol = PESO_TOL * Math.max(1, p.app.dividends.length);
    return (
      Math.abs(roundedDividends(p.app, rate, (d) => d.grossUsd) - p.dividend.dividendsClp) <= tol &&
      Math.abs(roundedDividends(p.app, rate, (d) => d.withholdingUsd) - p.dividend.taxPaidClp) <= tol
    );
  });
}

function valuesFit(pairs: readonly Pair[], basis: Basis): boolean {
  return pairs.every((p) => {
    if (p.asset == null || p.app == null) return true;
    const v = valueAt(p.app, basis);
    return v != null && Math.abs(v - p.asset.valueDec31Clp) <= valueTol(p.app, basis);
  });
}

function findBasis(pairs: readonly Pair[], appBasis: Basis, rates: readonly Dj1929Rate[], priceDates: readonly string[]): Basis {
  const rateOrder = [appBasis.rate, ...rates.filter((r) => r.date !== appBasis.rate.date)];
  const dateOrder = [appBasis.priceDate, ...priceDates.filter((d) => d !== appBasis.priceDate)];
  for (const rate of rateOrder) {
    if (!dividendsFit(pairs, rate.clp)) continue;
    for (const priceDate of dateOrder) if (valuesFit(pairs, { rate, priceDate })) return { rate, priceDate };
  }
  // No pair reproduces everything: the dividends alone may still say the rate (the closest one that fits).
  const withDividends = pairs.filter((p) => p.dividend != null && p.app != null);
  const residual = (rate: number) =>
    withDividends.reduce((s, p) => s + Math.abs(roundedDividends(p.app!, rate, (d) => d.grossUsd) - p.dividend!.dividendsClp), 0);
  const byDividends = withDividends.length === 0 ? [] : rateOrder.filter((r) => dividendsFit(pairs, r.clp)).sort((a, b) => residual(a.clp) - residual(b.clp));
  return byDividends[0] ? { rate: byDividends[0], priceDate: appBasis.priceDate } : appBasis;
}

function field(name: Dj1929BrokerField["field"], app: number | null, atBasis: number | null, informed: number | null, tol: number): Dj1929BrokerField {
  const differs = atBasis == null || informed == null ? atBasis !== informed : Math.abs(atBasis - informed) > tol;
  return { field: name, app, app_at_broker_basis: atBasis, informed, differs };
}

/**
 * One broker's file against the app's rows at that broker. `appRate` is the F22's year-end
 * observado; `appPriceDate` the close the app values at; `rates` the stored observados near the
 * year end; `priceDates` the close days the app has for the last days of the year.
 */
export function compareDj1929Broker(input: {
  file: Dj1929StoredFile;
  app: readonly Dj1929BrokerAppRow[];
  /** The app's interest at this broker; null when it has none there. */
  appInterest: Dj1929BrokerAppInterest | null;
  appRate: Dj1929Rate;
  rates: readonly Dj1929Rate[];
  priceDates: readonly string[];
}): Dj1929BrokerComparison {
  const { file, app, appRate } = input;
  const byTaxId = new Map<string, Pair>();
  const pair = (taxId: string): Pair => {
    let p = byTaxId.get(taxId);
    if (!p) {
      p = { app: null, asset: null, dividend: null };
      byTaxId.set(taxId, p);
    }
    return p;
  };
  for (const a of app) {
    if (byTaxId.get(a.taxId)?.app) throw new Error(`DJ 1929 ${file.broker}: two app rows for tax id ${a.taxId}`);
    pair(a.taxId).app = a;
  }
  const fileInterest: Extract<Dj1929CsvRow, { operation: 11 }>[] = [];
  for (const r of file.rows) {
    if (r.operation === 11) {
      fileInterest.push(r);
      continue;
    }
    const p = pair(r.taxId);
    if (r.operation === 13) {
      if (p.asset) throw new Error(`DJ 1929 ${file.broker} file ${file.fileName}: two asset rows for ${r.taxId}`);
      p.asset = r;
    } else {
      if (p.dividend) throw new Error(`DJ 1929 ${file.broker} file ${file.fileName}: two dividend rows for ${r.taxId}`);
      p.dividend = r;
    }
  }
  const pairs = [...byTaxId.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, p]) => p);

  // The app's own price day: every held security values at one close day (the valuation day's).
  const heldDates = [...new Set(app.filter((a) => a.units !== 0).map((a) => a.priceDate))];
  if (heldDates.length > 1) throw new Error(`DJ 1929 ${file.broker}: the app prices its holdings on several days (${heldDates.join(", ")})`);
  const appBasis: Basis = { rate: appRate, priceDate: heldDates[0] ?? null };
  const basis = findBasis(pairs, appBasis, input.rates, input.priceDates);

  const rows: Dj1929BrokerRow[] = [];
  for (const p of pairs) {
    const a = p.app;
    const appHasAsset = a != null && (a.units !== 0 || a.gainsClp !== 0 || a.lossesClp !== 0);
    if (p.asset != null || appHasAsset) {
      const appBasisValue = a ? valueAt(a, appBasis) : null;
      rows.push({
        operation: 13,
        tax_id: p.asset?.taxId ?? a!.taxId,
        name: a?.name ?? p.asset!.name,
        ticker: a?.ticker ?? null,
        only: p.asset == null ? "app" : appHasAsset ? null : "file",
        fields: [
          field("value_dec31", appBasisValue, a ? valueAt(a, basis) : null, p.asset?.valueDec31Clp ?? null, a ? valueTol(a, basis) : PESO_TOL),
          field("gains", a ? Math.round(a.gainsClp) : null, a ? Math.round(a.gainsClp) : null, p.asset?.gainsClp ?? null, PESO_TOL),
          field("losses", a ? Math.round(a.lossesClp) : null, a ? Math.round(a.lossesClp) : null, p.asset?.lossesClp ?? null, PESO_TOL),
        ],
      });
    }
    const appHasDividend = a != null && a.dividends.length > 0;
    if (p.dividend != null || appHasDividend) {
      const tol = PESO_TOL * Math.max(1, a?.dividends.length ?? 0);
      const at = (rate: number, pick: (d: { grossUsd: number; withholdingUsd: number }) => number) => (appHasDividend ? roundedDividends(a, rate, pick) : null);
      rows.push({
        operation: 10,
        tax_id: p.dividend?.taxId ?? a!.taxId,
        name: a?.name ?? p.dividend!.name,
        ticker: a?.ticker ?? null,
        only: p.dividend == null ? "app" : appHasDividend ? null : "file",
        fields: [
          field("dividends", at(appRate.clp, (d) => d.grossUsd), at(basis.rate.clp, (d) => d.grossUsd), p.dividend?.dividendsClp ?? null, tol),
          field("tax_paid", at(appRate.clp, (d) => d.withholdingUsd), at(basis.rate.clp, (d) => d.withholdingUsd), p.dividend?.taxPaidClp ?? null, tol),
        ],
      });
    }
  }
  const ai = input.appInterest;
  const appHasInterest = ai != null && ai.creditsUsd.length > 0;
  if (fileInterest.length > 0 || appHasInterest) {
    const tol = PESO_TOL * Math.max(1, ai?.creditsUsd.length ?? 0);
    const at = (rate: number) => (appHasInterest ? ai.creditsUsd.reduce((sum, usd) => sum + Math.round(usd * rate), 0) : null);
    const informed = fileInterest.length > 0 ? fileInterest.reduce((sum, r) => sum + r.interestClp, 0) : null;
    const first = fileInterest[0];
    rows.push({
      operation: 11,
      tax_id: ai?.taxId ?? first?.taxId ?? null,
      name: ai?.name ?? (fileInterest.map((r) => r.name).join(", ") || "?"),
      ticker: null,
      only: fileInterest.length === 0 ? "app" : appHasInterest ? null : "file",
      fields: [field("interest", at(appRate.clp), at(basis.rate.clp), informed, tol)],
    });
  }
  const differs = rows.some((r) => r.only != null || r.fields.some((f) => f.differs));
  return {
    broker: file.broker,
    file_name: file.fileName,
    received_at: file.receivedAt,
    status: differs ? "differs" : "agrees",
    rate: basis.rate.date === appRate.date ? null : basis.rate,
    price_date: basis.priceDate === appBasis.priceDate ? null : basis.priceDate,
    rows,
  };
}
