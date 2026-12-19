/**
 * Set an instrument's ISIN by hand (`market_symbols.isin`, `setInstrumentIsin`): no price provider
 * states one, and the US estate-exposure meter (`src/usEstateExposure.ts`) refuses a held stock
 * without it. Report-first: without --apply it prints the change and rolls back. With no ticker it
 * lists the tickers in use that have none.
 *
 *   npm run instrument:set-isin -w nw-tracker-server
 *   npm run instrument:set-isin -w nw-tracker-server -- --ticker=SPY --isin=US78462F1030 [--apply]
 *
 * The ISIN is read off the issuer's or the fund's own documents (a prospectus, a 20-F cover, the
 * exchange's listing page), never guessed from the ticker; its check digit is verified.
 */
import { db } from "../src/db.js";
import { marketSymbol, setInstrumentIsin, tickersInUse } from "../src/marketSymbols.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

class Rollback extends Error {}

function main(): void {
  const ticker = arg("ticker");
  const isin = arg("isin");
  if (!ticker && !isin) {
    const missing = tickersInUse().filter((t) => marketSymbol(t)?.isin == null);
    console.log(missing.length === 0 ? "Every ticker in use has an ISIN." : `Tickers in use without an ISIN:\n  ${missing.join("\n  ")}`);
    return;
  }
  if (!ticker || !isin) throw new Error("usage: --ticker=SPY --isin=US78462F1030 [--apply]");
  const apply = process.argv.includes("--apply");
  let out: ReturnType<typeof setInstrumentIsin> | null = null;
  try {
    db.transaction(() => {
      out = setInstrumentIsin(ticker, isin);
      if (!apply) throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  const r = out as ReturnType<typeof setInstrumentIsin> | null;
  if (!r) throw new Error("nothing set");
  console.log(`${apply ? "" : "[report only] "}${r.after.ticker}: ISIN ${r.before.isin ?? "(none)"} → ${r.after.isin}`);
  if (!apply) console.log("Re-run with --apply to write.");
}

main();
