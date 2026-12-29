/** Every `/api` route of the server, for `index.ts` and for the route walk on an empty install (`emptyInstallRoutes.test.ts`). */
import type express from "express";
import { registerMetaRoutes } from "./meta.js";
import { registerAccountsRoutes } from "./accounts.js";
import { registerMortgageRoutes } from "./mortgage.js";
import { registerCreditCardRoutes } from "./creditCard.js";
import { registerMovementsRoutes } from "./movements.js";
import { registerMovementMirrorsRoutes } from "./movementMirrors.js";
import { registerGroceriesRoutes } from "./groceries.js";
import { registerExportXlsxRoutes } from "./exportXlsx.js";
import { registerProjectionsRoutes } from "./projections.js";
import { registerBenchmarkRoutes } from "./benchmarks.js";
import { registerTaxReturnRoutes } from "./taxReturn.js";
import { registerBrokerCatalogRoutes } from "./brokerCatalogs.js";
import { registerTaxResidencyRoutes } from "./taxResidency.js";
import { registerIncomeRegimeRoutes } from "./incomeRegimes.js";
import { registerCalendarRoutes } from "./calendar.js";
import { registerPendingArrivalRoutes } from "./pendingArrivals.js";
import { registerShipmentRoutes } from "./shipments.js";
import { registerWealthPercentileRoutes } from "./wealthPercentile.js";
import { registerDashboardRoutes } from "./dashboard.js";
import { registerMarketRoutes } from "./market.js";
import { registerFlowsRoutes } from "./flows.js";
import { registerSyncRoutes } from "./sync.js";
import { registerIngestRoutes } from "./ingest.js";
import { registerJobRoutes } from "./jobs.js";
import { registerConditionRoutes } from "./conditions.js";
import { registerUsageRoutes } from "./usage.js";

/** Route registration order preserves the original monolithic file's order. */
export function registerApiRoutes(app: express.Express): void {
  registerMetaRoutes(app);
  registerAccountsRoutes(app);
  registerMortgageRoutes(app);
  registerCreditCardRoutes(app);
  registerMovementsRoutes(app);
  registerMovementMirrorsRoutes(app);
  registerGroceriesRoutes(app);
  registerExportXlsxRoutes(app);
  registerProjectionsRoutes(app);
  registerBenchmarkRoutes(app);
  registerTaxReturnRoutes(app);
  registerBrokerCatalogRoutes(app);
  registerTaxResidencyRoutes(app);
  registerIncomeRegimeRoutes(app);
  registerCalendarRoutes(app);
  registerPendingArrivalRoutes(app);
  registerShipmentRoutes(app);
  registerWealthPercentileRoutes(app);
  registerDashboardRoutes(app);
  registerMarketRoutes(app);
  registerFlowsRoutes(app);
  registerSyncRoutes(app);
  registerIngestRoutes(app);
  registerJobRoutes(app);
  registerConditionRoutes(app);
  registerUsageRoutes(app);
}
