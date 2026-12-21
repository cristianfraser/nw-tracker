/**
 * Correct an issuer's US estate-tax situs by hand (`issuer_situs_overrides`, `issuerSitus.ts`):
 * when the SEC's registrant for a ticker is not the security's issuer (a funding vehicle filing as
 * its parent's country), or the SEC lists no issuer for it (an unsponsored OTC ADR). The SEC read
 * never touches a correction. Report-first: without --apply it prints the change and rolls back.
 * With no arguments it lists the held-or-registered tickers under a US ISIN that have neither SEC
 * facts nor a correction (what the estate-tax meter refuses).
 *
 *   npm run instrument:set-situs -w nw-tracker-server
 *   npm run instrument:set-situs -w nw-tracker-server -- --ticker=XYZ --situs=foreign --country=Switzerland --note="unsponsored ADR; 20-F of the parent" [--apply]
 *
 * Read the issuer's place of incorporation off its own filings (a 10-K / 20-F cover page).
 */
import { db } from "../src/db.js";
import { isinCountry } from "../src/isin.js";
import { issuerSitusOfTicker, setIssuerSitusOverride } from "../src/issuerSitus.js";
import { marketSymbol, tickersInUse } from "../src/marketSymbols.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

class Rollback extends Error {}

function describe(ticker: string): string {
  const v = issuerSitusOfTicker(ticker);
  if (!v) return "(no SEC facts, no correction)";
  return `${v.situs} (${v.basis}${v.country ? `, ${v.country}` : ""})`;
}

function main(): void {
  const ticker = arg("ticker");
  const situs = arg("situs");
  if (!ticker && !situs) {
    const missing = tickersInUse().filter((t) => {
      const sym = marketSymbol(t);
      return sym?.isin != null && isinCountry(sym.isin) === "US" && sym.instrument_type !== "MONEYMARKET" && issuerSitusOfTicker(t) == null;
    });
    console.log(
      missing.length === 0
        ? "Every ticker in use under a US ISIN has SEC facts or a correction."
        : `Tickers in use under a US ISIN with no SEC facts or correction:\n  ${missing.join("\n  ")}`
    );
    return;
  }
  if (!ticker || (situs !== "us" && situs !== "foreign")) {
    throw new Error('usage: --ticker=XYZ --situs=us|foreign [--country="..."] --note="why" [--apply]');
  }
  const note = arg("note") ?? "";
  const country = arg("country") ?? null;
  const apply = process.argv.includes("--apply");
  const before = describe(ticker);
  let after = "";
  try {
    db.transaction(() => {
      setIssuerSitusOverride({ ticker, situs, country, note, recordedAt: new Date().toISOString() });
      after = describe(ticker);
      if (!apply) throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  console.log(`${apply ? "" : "[report only] "}${ticker.toUpperCase()}: ${before} → ${after}`);
  if (!apply) console.log("Re-run with --apply to write.");
}

main();
