import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bankAccountMovementsKind, createIngestClient } from "nw-tracker-contracts";
import { propertyLoanPairs } from "./accountRoles.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { cachedFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { INGEST_HANDLERS } from "./ingestHandlers.js";
import { registerIngestRoutes } from "./routes/ingest.js";
import { db } from "./db.js";
import { checkMortgageCardMatches } from "./mortgagePaymentCardMatch.js";
import { registerAccountsRoutes } from "./routes/accounts.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { registerFlowsRoutes } from "./routes/flows.js";
import { registerMortgageRoutes } from "./routes/mortgage.js";
import { terminalErrorHandler } from "./terminalErrorHandler.js";

/**
 * An install with no property and no loan (the generated test person has neither): every page that
 * shows real estate answers with an empty state, never a 500, and the nightly mortgage check has
 * nothing to demand.
 */
describe("an install with no real estate", () => {
  let server: Server;
  let base = "";
  let skip = false;
  const CUOTA_TEXT = "PAGO DIVIDENDO HIPOTECARIO BANCO VITEST NRE";

  beforeAll(async () => {
    // A dev copy with a depto of its own is another test's subject.
    skip = propertyLoanPairs().length > 0;
    const app = express();
    app.use(express.json());
    registerAccountsRoutes(app);
    registerDashboardRoutes(app);
    registerFlowsRoutes(app);
    registerMortgageRoutes(app);
    registerIngestRoutes(app, {
      kinds: [bankAccountMovementsKind],
      handlers: { "bank_account.movements": INGEST_HANDLERS["bank_account.movements"] },
      auth: { token: null, allowRemote: false, demoMode: false },
    });
    app.use(terminalErrorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    db.prepare(`DELETE FROM movements WHERE note LIKE ?`).run(`%${CUOTA_TEXT}%`);
    clearAggregationCache();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const paths = [
    "/api/accounts",
    "/api/dashboard/page-bundle",
    "/api/dashboard/nav-snapshot",
    "/api/dashboard/overview-daily",
    "/api/flows/overview",
    "/api/flows/expenses/summary",
    "/api/flows/expenses/real-estate",
    "/api/flows/expenses/real-estate/property-accounts",
    "/api/flows/expenses/real-estate/candidates",
    "/api/flows/expenses/real-estate/unlinked-purchases",
    "/api/flows/deposits",
    "/api/flows/pl",
    "/api/reminders/mortgage-uf",
    "/api/upcoming-payments/recurring",
    "/api/portfolio-groups/liabilities/liabilities-glance",
    "/api/portfolio-groups/liabilities_mortgage/mortgage-glance",
    "/api/portfolio-groups/liabilities_mortgage/mortgage-ledger",
    "/api/portfolio-groups/real_estate/real-estate-glance",
    "/api/groups/real_estate/consolidated-tables",
    "/api/groups/liabilities/consolidated-tables",
  ];

  for (const path of paths) {
    it(`GET ${path} is not a server error`, async () => {
      if (skip) return;
      const res = await fetch(`${base}${path}`);
      const body = await res.text();
      expect(res.status, body.slice(0, 400)).toBeLessThan(500);
    });
  }

  it("declares no property, no loan and no loan payment", () => {
    if (skip) return;
    expect(propertyLoanPairs()).toEqual([]);
    expect((db.prepare(`SELECT COUNT(*) AS c FROM loan_payments`).get() as { c: number }).c).toBe(0);
  });

  it("the nightly mortgage check passes with nothing to judge", () => {
    if (skip) return;
    expect(checkMortgageCardMatches().ok).toBe(true);
  });

  it("a bank listing with a mortgage cuota's debit imports as an ordinary expense", async () => {
    if (skip) return;
    const client = createIngestClient({ baseUrl: base, feederId: "vitest", connectionRetryDelaysMs: [] });
    const result = await client.send(
      bankAccountMovementsKind,
      {
        account: { issuer: "santander", product: "checking", currency: "clp" },
        movements: [{ date: "1993-03-10", description: CUOTA_TEXT, currency: "clp", amount: -612_345, document_no: null, wire_reference: null }],
        rejected_rows: [],
      },
      { channel: "file", ref: "vitest-no-real-estate.xlsx", fetched_at: "1993-03-10T15:00:00-03:00" }
    );
    expect(result.status).toBe("applied");
    clearAggregationCache();
    const line = cachedFlowsExpenseLines().find((l) => (l.merchant ?? "").includes(CUOTA_TEXT));
    expect(line).toBeDefined();
    expect(line!.amount_clp).toBe(612_345);
    // A plain expense: no deposit pairing, no loan, nothing demanding accounts.
    expect(line!.expense_deposit_links ?? []).toEqual([]);
    expect(checkMortgageCardMatches().ok).toBe(true);
  });
});
