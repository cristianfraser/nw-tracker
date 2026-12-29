/**
 * The API of a brand-new install, in its own process, for `emptyInstallRoutes.test.ts`: an in-memory database
 * built from the schema baseline (the parent sets `NW_TRACKER_TEST_DB=:memory:`), so it never holds another
 * test's rows. `argv[2]` is `bare` (nothing stored) or `rates` (what an install with no Banco Central account
 * has after its first sync: the dollar, the SII's UF, UTM, observado and IPC; no euro) or `recent` (the same
 * series, holding only the last year: a history not yet loaded). `argv[3]`, when given, is
 * the type of one account to create, empty, as the panel does.
 *
 * Spawned by path, so `knip.config.ts` lists it as an entry. Prints one JSON line, `{ port, routes, account }`: the GET patterns the router holds and the account's id.
 */
import express from "express";
import { PANEL_ACCOUNT_TYPES } from "nw-tracker-contracts/requests/accounts";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { initServerConfig } from "../config.js";
import { createPanelAccount } from "../createPanelAccount.js";
import { db } from "../db.js";
import { SECURITY_ITEM_NOT_FOUND, useSecurityRun } from "../serverKeychain.js";
import { seedNavTree } from "../seedNavTree.js";
import { assertAccountsPlaced } from "../accountPlacement.js";
import { syncCardToCardPaymentTransfersAtBoot } from "../cardToCardPayments.js";
import { settleHistoryGaps } from "../historyGapsSettle.js";
import { registerApiRoutes } from "../routes/apiRoutes.js";
import { terminalErrorHandler } from "../terminalErrorHandler.js";

if (process.env.NW_TRACKER_TEST_DB !== ":memory:") throw new Error("this script only runs on an in-memory database");

// Nothing leaves this process and no Keychain is asked: a new install, on whatever machine runs the suite.
useSecurityRun(() => ({ status: SECURITY_ITEM_NOT_FOUND, stdout: "", stderr: "" }));
globalThis.fetch = async (input) => {
  throw new Error(`no network in the empty-install server: ${String(input)}`);
};

/** Every day from `from` through today. */
function daysFrom(from: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${chileCalendarTodayYmd()}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** `rates`: the dollar from the portfolio start of an empty ledger, the SII's tables from 2013. */
function storeRates(dollarFrom: string, siiFrom: string): void {
  db.transaction(() => {
    const fx = db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 900)`);
    const observado = db.prepare(`INSERT INTO fx_daily_bcentral (date, clp_per_usd) VALUES (?, 900)`);
    for (const d of daysFrom(dollarFrom)) {
      fx.run(d);
      observado.run(d);
    }
    const uf = db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, 38000)`);
    const utm = db.prepare(`INSERT INTO utm_daily (date, utm_clp) VALUES (?, 66000)`);
    const sii = daysFrom(siiFrom);
    for (const d of sii) {
      uf.run(d);
      utm.run(d);
    }
    const ipc = db.prepare(`INSERT INTO ipc_official_monthly (month, variation_pct, index_points) VALUES (?, 0, 100)`);
    for (const month of new Set(sii.map((d) => `${d.slice(0, 7)}-01`))) ipc.run(month);
  })();
}

const state = process.argv[2];
if (state === "rates") storeRates("2010-01-01", "2013-01-01");
else if (state === "recent") {
  const aYearAgo = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
  storeRates(aYearAgo, aYearAgo);
} else if (state !== "bare") throw new Error(`unknown state «${state}»`);

seedNavTree();
assertAccountsPlaced();
initServerConfig();
syncCardToCardPaymentTransfersAtBoot();
settleHistoryGaps();

/** Where the panel files an empty account of each type this script makes. */
const BUCKETS = { clp_cash: "checking_accounts", usd_cash: "checking_accounts", equity: "brokerage_acciones" } as const;

function createOneAccount(type: string): number {
  const accountType = PANEL_ACCOUNT_TYPES.find((t) => t === type);
  if (accountType !== "clp_cash" && accountType !== "usd_cash" && accountType !== "equity") {
    throw new Error(`no bucket for account type «${type}»`);
  }
  return createPanelAccount({
    account: {
      account_type: accountType,
      name: "Empty account",
      bucket_slug: BUCKETS[accountType],
      ...(accountType === "equity" ? { ticker: "SPY" } : {}),
      exclude_from_group_totals: false,
    },
  }).account_id;
}

const account = process.argv[3] === undefined ? null : createOneAccount(process.argv[3]);

const app = express();
app.use(express.json());
registerApiRoutes(app);
app.use(terminalErrorHandler);

const routes = app.router.stack.flatMap((layer) => {
  const route = layer.route as { path: string; stack: { method: string }[] } | undefined;
  return route && route.stack.some((s) => s.method === "get") ? [route.path] : [];
});

const server = app.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  // Not `console.log`, which this server stamps with the time.
  process.stdout.write(`${JSON.stringify({ port: address.port, routes: [...new Set(routes)], account })}\n`);
});
