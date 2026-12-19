/**
 * Set an instrument's issuer address by hand (`instrument_issuers`, `setInstrumentIssuer`): the
 * domicilio and ciudad the DJ 1929's dividend rows print. Report-first: without --apply it prints
 * the change and rolls back. With no arguments it lists the tickers in use whose ISIN is not
 * Chilean (or that have none) and that have no issuer row.
 *
 *   npm run instrument:set-issuer -w nw-tracker-server
 *   npm run instrument:set-issuer -w nw-tracker-server -- --ticker=SPY --domicile="..." --city="..." [--apply]
 *
 * Read the address off the issuer's own filings (a 10-K / 20-F cover, the fund's prospectus).
 */
import { db } from "../src/db.js";
import { instrumentIssuer, setInstrumentIssuer } from "../src/instrumentIssuers.js";
import { marketSymbol, tickersInUse } from "../src/marketSymbols.js";
import { isinCountry } from "../src/isin.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

class Rollback extends Error {}

function main(): void {
  const ticker = arg("ticker");
  const domicile = arg("domicile");
  const city = arg("city");
  if (!ticker && !domicile && !city) {
    const missing = tickersInUse().filter((t) => {
      const isin = marketSymbol(t)?.isin ?? null;
      return (isin == null || isinCountry(isin) !== "CL") && instrumentIssuer(t) == null;
    });
    console.log(missing.length === 0 ? "Every non-Chilean ticker in use has an issuer." : `Tickers in use without an issuer:\n  ${missing.join("\n  ")}`);
    return;
  }
  if (!ticker || domicile == null || city == null) throw new Error('usage: --ticker=SPY --domicile="..." --city="..." [--apply]');
  const apply = process.argv.includes("--apply");
  let out: ReturnType<typeof setInstrumentIssuer> | null = null;
  try {
    db.transaction(() => {
      out = setInstrumentIssuer(ticker, domicile, city);
      if (!apply) throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  const r = out as ReturnType<typeof setInstrumentIssuer> | null;
  if (!r) throw new Error("nothing set");
  const show = (i: { domicile: string; city: string } | null) => (i ? `${i.domicile} / ${i.city}` : "(none)");
  console.log(`${apply ? "" : "[report only] "}${r.after.ticker}: issuer ${show(r.before)} → ${show(r.after)}`);
  if (!apply) console.log("Re-run with --apply to write.");
}

main();
