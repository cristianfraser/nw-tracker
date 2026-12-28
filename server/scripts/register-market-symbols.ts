/**
 * Backfill the instrument registry (`market_symbols`, migration 305): register every ticker the
 * app prices that has no row, and refresh rows whose facts a price provider now states
 * differently (market kind, quote currency, display symbol). Report-first: without --apply it
 * prints what it would write and changes nothing.
 *
 *   npm run register:market-symbols -w nw-tracker-server -- [--only=SPY,BTC-USD] [--apply] [--quiet]
 *
 * Provider per ticker: CoinGecko when it knows the symbol (the coins), else Yahoo. Rows declared by
 * the demo generator or a fixture are not re-verified. What a provider answered is written; a ticker it did not
 * answer for, or cannot classify, is named. When `registerInstrument` refuses one (stored bars in another
 * currency), nothing is written. Idempotent: a second run reports «nothing to register».
 *
 * **Whatever a provider says or does not say, the exit code is 0**: the deploy runs this with --apply, and a Yahoo
 * outage must not fail it. With --apply the app's messages say what is
 * left: a notification for a ticker in use with no row (its readers throw), a log for a row that could not be
 * checked again (--quiet leaves none: the deploy agent's hourly retry). The line `unregistered: A,B` names the tickers
 * in use still without a row, which that agent asks again (`retry_registration`). A non-zero exit is a crash.
 *
 * Importing db.ts applies pending migrations to the database it opens; point NW_TRACKER_TEST_DB at a copy to rehearse.
 */
import {
  applyInstrumentRegistrationPlan,
  planInstrumentRegistration,
  registrationLeftoverMessage,
  type PlannedRegistration,
} from "../src/instrumentRegistrationPlan.js";
import { insertAppMessage } from "../src/appMessages.js";
import { unregisteredTickersInUse } from "../src/marketSymbols.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

function table(items: PlannedRegistration[]): string {
  const head = ["action", "ticker", "provider", "market", "ccy", "display", "name", "changes"];
  const rows = items.map((i) => [
    i.action,
    i.ticker,
    i.provider,
    i.facts.market_kind,
    i.facts.quote_currency ?? "index",
    i.facts.display_symbol,
    i.facts.name ?? "-",
    i.changes.join("; ") || "-",
  ]);
  const widths = head.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c]!.length)));
  const line = (r: string[]) => r.map((v, c) => v.padEnd(widths[c]!)).join("  ").trimEnd();
  return [line(head), ...rows.map(line)].join("\n");
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const onlyArg = arg("only");
  const only = onlyArg ? onlyArg.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
  const plan = await planInstrumentRegistration({ only });
  if (plan.items.length === 0 && plan.failures.length === 0) {
    console.log("nothing to register");
    return;
  }
  if (plan.items.length > 0) console.log(table(plan.items));
  for (const f of plan.failures) console.error(`FAILED ${f.ticker} (${f.provider}): ${f.error}`);
  if (!apply) {
    console.log(`${plan.items.length} instrument(s) to write; run with --apply`);
    return;
  }
  const refused = applyInstrumentRegistrationPlan(plan);
  for (const f of refused) console.error(`REFUSED ${f.ticker} (${f.provider}): ${f.error}`);
  console.log(refused.length > 0 ? "nothing written" : `registered ${plan.items.length} instrument(s)`);
  const failures = [...plan.failures, ...refused];
  const missing = new Set(unregisteredTickersInUse());
  const unregistered = [...new Set(failures.map((f) => f.ticker))].filter((t) => missing.has(t));
  if (unregistered.length > 0) console.log(`unregistered: ${unregistered.join(",")}`);
  const message = process.argv.includes("--quiet") ? null : registrationLeftoverMessage(failures);
  if (message) insertAppMessage(message.kind, message.title, message.body);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
