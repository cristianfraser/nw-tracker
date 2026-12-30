/**
 * The API of a new install, in its own process, for `emptyInstallRoutes.test.ts`: an in-memory database
 * built from the schema baseline (the parent sets `NW_TRACKER_TEST_DB=:memory:`), so it never holds another
 * test's rows. The parent moves it through {@link STEPS} by name over the IPC channel, as an install's first
 * sync and first import would, with whatever an earlier step's requests left cached.
 *
 * Spawned by path, so `knip.config.ts` lists it as an entry. It answers `{ port, routes }` once up (the GET
 * patterns the router holds) and `{ account }` per step, and ends with its parent.
 */
import express from "express";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "../chileDate.js";
import { initServerConfig } from "../config.js";
import { createPanelAccount } from "../createPanelAccount.js";
import { db } from "../db.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";
import { applyBrokerNotifications } from "../brokerNotificationsApply.js";
import { importCheckingCartola } from "../checkingCartolaImport.js";
import { declareFintualGoal } from "../fintualGoalDeclare.js";
import { insertMovement } from "../movementWrites.js";
import { brokerNotification } from "./brokerNotificationFixtures.js";
import { billedLine, statementDocument } from "./cardDocuments.js";
import { createTempCardMaster } from "./tempCardMaster.js";
import { SECURITY_ITEM_NOT_FOUND, useSecurityRun } from "../serverKeychain.js";
import { seedNavTree } from "../seedNavTree.js";
import { assertAccountsPlaced } from "../accountPlacement.js";
import { syncCardToCardPaymentTransfersAtBoot } from "../cardToCardPayments.js";
import { settleHistoryGaps } from "../historyGapsSettle.js";
import { registerApiRoutes } from "../routes/apiRoutes.js";
import { terminalErrorHandler } from "../terminalErrorHandler.js";

if (process.env.NW_TRACKER_TEST_DB !== ":memory:") throw new Error("this script only runs on an in-memory database");
if (process.env.NW_TRACKER_ROOT_DOTENV !== "0") throw new Error("this script must not read the checkout's .env");

// Nothing leaves this process and no Keychain is asked: a new install, on whatever machine runs the suite.
useSecurityRun(() => ({ status: SECURITY_ITEM_NOT_FOUND, stdout: "", stderr: "" }));
globalThis.fetch = async (input) => {
  throw new Error(`no network in the empty-install server: ${String(input)}`);
};

const today = chileCalendarTodayYmd();
/** Closed, its January rate long published, whatever day the suite runs. */
const closedYear = Number(today.slice(0, 4)) - 2;

/** Every day from `from` through today. */
function daysFrom(from: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= today; d = chileCalendarAddDays(d, 1)) out.push(d);
  return out;
}

/**
 * What an install with no Banco Central account has after a sync: the dollar, the SII's UF, UTM, observado and
 * IPC; no euro. Days already stored stay.
 */
function storeRates(dollarFrom: string, siiFrom: string): void {
  db.transaction(() => {
    const fx = db.prepare(`INSERT OR IGNORE INTO fx_daily (date, clp_per_usd) VALUES (?, 900)`);
    const observado = db.prepare(`INSERT OR IGNORE INTO fx_daily_bcentral (date, clp_per_usd) VALUES (?, 900)`);
    for (const d of daysFrom(dollarFrom)) {
      fx.run(d);
      observado.run(d);
    }
    const uf = db.prepare(`INSERT OR IGNORE INTO uf_daily (date, clp_per_uf) VALUES (?, 38000)`);
    const utm = db.prepare(`INSERT OR IGNORE INTO utm_daily (date, utm_clp) VALUES (?, 66000)`);
    const sii = daysFrom(siiFrom);
    for (const d of sii) {
      uf.run(d);
      utm.run(d);
    }
    const ipc = db.prepare(`INSERT OR IGNORE INTO ipc_official_monthly (month, variation_pct, index_points) VALUES (?, 0, 100)`);
    for (const month of new Set(sii.map((d) => `${d.slice(0, 7)}-01`))) ipc.run(month);
  })();
}

let account: number | null = null;

const RATE_TABLES = ["fx_daily", "fx_daily_bcentral", "uf_daily", "utm_daily", "ipc_official_monthly"] as const;
const forget = (tables: readonly string[]) => tables.forEach((table) => db.prepare(`DELETE FROM ${table}`).run());

/** The states of the install, each on top of the ones before it. */
const STEPS = {
  recent_rates: () => {
    const aYearAgo = chileCalendarAddDays(today, -400);
    storeRates(aYearAgo, aYearAgo);
  },
  rates: () => storeRates("2010-01-01", "2013-01-01"),
  /** A boleta the SII states, and no ledger. */
  fee_receipt: () => {
    db.prepare(
      `INSERT INTO sii_issued_fee_receipts (number, issued_on, payer_name, gross_clp, retention_clp, retained_by, source_file)
       VALUES (1, ?, 'Synthetic SpA', 1000000, 137500, 'payer', 'empty-install')`
    ).run(`${closedYear}-05-10`);
  },
  account: () => {
    account = createPanelAccount({
      account: { account_type: "clp_cash", name: "Empty account", bucket_slug: "checking_accounts", exclude_from_group_totals: false },
    }).account_id;
  },
  movement: () => {
    if (account === null) throw new Error("no account to move money on");
    insertMovement({ accountId: account, amount: 250_000, currency: "clp", occurredOn: `${closedYear}-03-15`, evidence: APP_EVIDENCE });
  },
  /** The ledger stays; the closing rate of its year does not. */
  no_closing_rate: () => {
    db.prepare(`DELETE FROM fx_daily_bcentral WHERE date BETWEEN ? AND ?`).run(`${closedYear + 1}-01-01`, `${closedYear + 1}-01-31`);
  },
  /** Dollars entered by hand. */
  dollar_account: () => {
    const dollars = createPanelAccount({
      account: { account_type: "usd_cash", name: "Dollar account", bucket_slug: "checking_accounts", exclude_from_group_totals: false },
    }).account_id;
    insertMovement({ accountId: dollars, amount: 900, currency: "usd", flowKind: "deposit", occurredOn: `${closedYear}-04-15`, evidence: APP_EVIDENCE });
  },
  /** Installs whose person has one thing only, each on a server of its own with its rates. A card, by its statement: no movement. */
  only_a_card: () => {
    const accountId = createTempCardMaster({ issuer: "santander", last4: "4973", key: "empty-install" });
    const card = { accountId, issuer: "santander" as const, number: "000049730000", last4: "4973" };
    const month = chileCalendarAddDays(`${today.slice(0, 7)}-01`, -20).slice(0, 7);
    statementDocument(card, { from: `${month}-01`, close: `${month}-20` }, [billedLine(`${month}-05`, "CAFE DEMO", 12_000)])();
    // The name the coverage page reads the card and the currency from.
    db.prepare(`UPDATE cc_statements SET source_pdf = ? WHERE account_id = ?`).run(`${month}-20 tarjeta 4973.pdf`, accountId);
    account = accountId;
  },
  /** A checking account, by its cartola. */
  only_a_bank_account: () => {
    account = createPanelAccount({
      account: { account_type: "clp_cash", name: "Checking account", bucket_slug: "checking_accounts", exclude_from_group_totals: false },
    }).account_id;
    const month = `${closedYear}-03`;
    importCheckingCartola(account, {
      source_file: "empty-install.xlsx",
      period_month: month,
      period_from: `${month}-01`,
      period_to: `${month}-31`,
      saldo_inicial_clp: 100_000,
      saldo_final_clp: 70_000,
      movements: [{ occurred_on: `${month}-12`, amount_clp: -30_000, branch: "Principal", description: "Compra demo", document_no: "" }],
      skipped: [],
      notes: [],
    });
  },
  /** A goal of Fintual, by its mail. */
  only_fintual: () => {
    account = declareFintualGoal({ goalId: "990088100", name: "Demo goal", fundName: "Demo Fund", publicSerie: 990188, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId;
    applyBrokerNotifications({
      broker: "fintual",
      notifications: [
        brokerNotification({
          kind: "goal_investment",
          subject: "Invertimos tu plata",
          occurred_at: `${closedYear}-03-15T16:00:00.000Z`,
          message_id: "<empty-install@test>",
          amount: 200_000,
          currency: "clp",
          executed_on: `${closedYear}-03-15`,
          allocations: [{ goal_name: "Demo goal", fund_name: "Demo Fund", serie: "A", apv_regime: null, amount: 200_000, units: "150.5" }],
        }),
      ],
    });
  },
  /** The first import waits for the dollar's history only: the other series may still be loading. */
  only_dollar_rates: () => forget(RATE_TABLES.filter((t) => t !== "fx_daily")),
  /** The ledger stays and no rate does: money entered by hand before the first market sync (the import waits for it). */
  no_rates: () => {
    forget(RATE_TABLES);
  },
} as const;
export type InstallStep = keyof typeof STEPS;

seedNavTree();
assertAccountsPlaced();
initServerConfig();
syncCardToCardPaymentTransfersAtBoot();
settleHistoryGaps();

const app = express();
app.use(express.json());
registerApiRoutes(app);
app.use(terminalErrorHandler);

const routes = app.router.stack.flatMap((layer) => {
  const route = layer.route as { path: string; stack: { method: string }[] } | undefined;
  return route && route.stack.some((s) => s.method === "get") ? [route.path] : [];
});

const say = (message: object) => {
  if (!process.send) throw new Error("this script answers its parent over an IPC channel");
  process.send(message);
};
process.on("disconnect", () => process.exit(0));
process.on("message", (step: InstallStep) => {
  STEPS[step]();
  say({ account });
});

const server = app.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  say({ port: address.port, routes: [...new Set(routes)] });
});
