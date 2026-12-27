import express from "express";
import { httpRequestLogMiddleware } from "./httpRequestLog.js";
import { apiInFlightMiddleware } from "./apiRequestsInFlight.js";
import { apiVersionMiddleware } from "./apiVersion.js";
import { assertAccountsPlaced } from "./accountPlacement.js";
import { seedNavTree } from "./seedNavTree.js";
import { startGlobalSyncScheduler } from "./globalSyncScheduler.js";
import { startLiveMarketQuotesScheduler } from "./liveMarketQuotesScheduler.js";
import { loadRootDotenv } from "./rootDotenv.js";
import {
  apiCorsMiddleware,
  crossSiteWriteGuardMiddleware,
  demoReadOnlyMiddleware,
  frameGuardMiddleware,
  hostAllowlistMiddleware,
  resolveBindHost,
  useCaseSensitiveRouting,
} from "./httpSecurity.js";
import { bootstrapDemoModeIfEnabled, settleDemoPristineAtBoot } from "./demoMode.js";
import { describeServerConfig, initServerConfig } from "./config.js";
import { requestContext } from "./requestContext.js";
import { demoOwnerCookieMiddleware, demoVisitLogMiddleware } from "./demoAnalytics.js";
import { startDemoArrivals } from "./demoArrivals.js";
import { startEventLoopStallLog, stallLogRequestMiddleware } from "./eventLoopStallLog.js";
import { demoWriteQuotaMiddleware, startDemoResetScheduler } from "./demoWritable.js";
import { pinClientDist, registerClientDistStatic, serveClientDistEnabled } from "./staticClientDist.js";
import { startCacheCanaryJob, stopCacheCanaryChild } from "./cacheCanary.js";
import { startDashboardCacheWarmer } from "./dashboardCacheWarmer.js";
import { startLiveQuoteExpiry } from "./liveQuoteExpiry.js";
import { startMarketSessionEdges } from "./marketSessionEdges.js";
import { ensureCacheFresh } from "./cacheRegistry.js";
import { runDueClockMoves } from "./clockMoves.js";
import { watchLoopArrivals } from "./loopTurn.js";
import { runAsOwnWrite } from "./liveQuotesStamp.js";
import { startDbBackupScheduler } from "./dbBackupScheduler.js";
import { startLateDocumentCheck } from "./lateDocuments.js";
import { startReminders } from "./reminders.js";
import { startDemoMarketPublishJob } from "./demoMarketPublishJob.js";
import { registerMetaRoutes } from "./routes/meta.js";
import { registerAccountsRoutes } from "./routes/accounts.js";
import { registerMortgageRoutes } from "./routes/mortgage.js";
import { registerCreditCardRoutes } from "./routes/creditCard.js";
import { registerMovementsRoutes } from "./routes/movements.js";
import { registerMovementMirrorsRoutes } from "./routes/movementMirrors.js";
import { registerGroceriesRoutes } from "./routes/groceries.js";
import { registerExportXlsxRoutes } from "./routes/exportXlsx.js";
import { registerProjectionsRoutes } from "./routes/projections.js";
import { registerBenchmarkRoutes } from "./routes/benchmarks.js";
import { registerTaxReturnRoutes } from "./routes/taxReturn.js";
import { registerBrokerCatalogRoutes } from "./routes/brokerCatalogs.js";
import { registerTaxResidencyRoutes } from "./routes/taxResidency.js";
import { registerIncomeRegimeRoutes } from "./routes/incomeRegimes.js";
import { registerCalendarRoutes } from "./routes/calendar.js";
import { registerPendingArrivalRoutes } from "./routes/pendingArrivals.js";
import { registerShipmentRoutes } from "./routes/shipments.js";
import { registerWealthPercentileRoutes } from "./routes/wealthPercentile.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { registerMarketRoutes } from "./routes/market.js";
import { registerFlowsRoutes } from "./routes/flows.js";
import { registerSyncRoutes } from "./routes/sync.js";
import { registerIngestRoutes } from "./routes/ingest.js";
import { registerJobRoutes } from "./routes/jobs.js";
import { registerConditionRoutes } from "./routes/conditions.js";
import { startConditionTriagePick } from "./conditionTriage/triageQueue.js";
import { startIngestRunScheduler } from "./ingestRunScheduler.js";
import { startIngestMailProbe } from "./ingestMailProbe.js";
import { startJobQueueExecutor } from "./jobQueueExecutor.js";
import { syncCardToCardPaymentTransfersAtBoot } from "./cardToCardPayments.js";
import { settleHistoryGaps } from "./historyGapCondition.js";
import { registerUsageRoutes } from "./routes/usage.js";
import { flushUsageLog, startUsageLogFlusher, usageLogEnabled, usageLogMiddleware } from "./usageLog.js";
import { installGracefulShutdown } from "./gracefulShutdown.js";
import { stopAllScheduledJobs } from "./schedulerKernel.js";
import { db } from "./db.js";
import { jsonResponseMiddleware } from "./jsonResponse.js";
import { LIVE_INPUTS_HEADER, liveInputsMiddleware } from "./liveInputsHeader.js";
import { terminalErrorHandler } from "./terminalErrorHandler.js";
import { guardRuntime, reportRuntimeError } from "./runtimeErrors.js";
import { startRuntimeErrorsSweep } from "./runtimeErrorsSweep.js";

seedNavTree();
// The seed places no account: one that is not where its asset group says fails the boot.
assertAccountsPlaced();

loadRootDotenv();
// Every flag is parsed once here, with the demo and background-jobs defaults in one declared order.
const config = initServerConfig();
console.log(describeServerConfig(config));
await bootstrapDemoModeIfEnabled();
syncCardToCardPaymentTransfersAtBoot();
settleHistoryGaps();
settleDemoPristineAtBoot();

const app = express();
// Before any middleware: the guards read the path as written, so routes must match it as written.
useCaseSensitiveRouting(app);
const PORT = config.port;
const HOST = resolveBindHost();


/** Safety net for rejections outside routes (schedulers catch their own): each is a server error. */
process.on("unhandledRejection", (reason) => {
  reportRuntimeError("process:unhandledRejection", reason);
});
/**
 * A synchronous throw nothing caught (a timer, an event callback): recorded at once, then the
 * process exits as Node would (launchd restarts it). Staying up would run on whatever state the
 * throw left half-done.
 */
process.on("uncaughtException", (err) => {
  reportRuntimeError("process:uncaughtException", err, { immediate: true });
  process.exit(1);
});

// No other site may frame a page of the app (httpSecurity.ts), in both modes.
app.use(frameGuardMiddleware());
// Other websites stay out of the personal API (off in the demo): a rebound Host is refused, then
// a write from another site's page (httpSecurity.ts).
app.use(hostAllowlistMiddleware(config));
app.use(apiCorsMiddleware([LIVE_INPUTS_HEADER], config));
app.use(crossSiteWriteGuardMiddleware(config));
// The cache warmer steps aside while a request is in flight (apiRequestsInFlight.ts).
app.use(apiInFlightMiddleware());
app.use(stallLogRequestMiddleware());
app.use(httpRequestLogMiddleware);
if (usageLogEnabled()) app.use(usageLogMiddleware());
// `res.json` on /api: serialized once per cached payload, gzip/brotli above 1 KB (jsonResponse.ts).
app.use(jsonResponseMiddleware());
app.use(liveInputsMiddleware());
// A tab still running a client built for another API version is refused (409 `client_outdated`)
// and reloads onto the served client (apiVersion.ts, client/src/clientBuild.ts).
app.use(apiVersionMiddleware());
if (config.profile.readOnlyApi) {
  // Render terminates TLS: without this every visitor's req.ip is the proxy's, so the
  // analytics visitor hash would collapse to a single id.
  app.set("trust proxy", 1);
  app.use(demoReadOnlyMiddleware());
  app.use(demoWriteQuotaMiddleware());
  app.use(demoOwnerCookieMiddleware());
  app.use(demoVisitLogMiddleware());
  console.log(
    "demo: /api is read-only but for a few counted edits, reset to the generated state when idle and nightly; " +
      "anonymous visit analytics + usage log in DEMO_ANALYTICS_DB (DEMO_MODE=1)"
  );
}
const jsonBody = express.json({ limit: "2mb" });
// An ingest payload can carry a whole document set (every parsed card statement is ~4 MB as
// columns); the ingest routes take local connections only (`ingestAuth.ts`).
const ingestJsonBody = express.json({ limit: "32mb" });
app.use((req, res, next) => (req.path.startsWith("/api/ingest/") ? ingestJsonBody : jsonBody)(req, res, next));
// Before any cached read: a move the clock made since the last request whose timer has not fired yet.
// Outside the own-write scope below, so a write another connection made and applied here is announced.
app.use((_req, _res, next) => {
  guardRuntime("clock-moves", () => runDueClockMoves());
  next();
});
// Once a request that can write has answered (a person's write, or the ingest service and the
// deploy agent), apply the change log: the cache registry drops the families that read what the
// request wrote and the warmer schedules a rebuild. A heartbeat, a claim or a run report writes
// only the queue and the run log, which the log does not cover, so it drops nothing.
// A person's write runs as an own write (`runAsOwnWrite`, liveQuotesStamp.ts), the log applied after it too: the
// stamp does not announce it, since the client that wrote refetches what it touched.
app.use((req, res, next) => {
  const { kind } = requestContext(req);
  // A throw in a `finish` listener would be uncaught: it is recorded as a server error instead.
  if (kind === "machine") res.on("finish", () => guardRuntime("cache:finish", ensureCacheFresh));
  if (kind !== "api-write") return next();
  res.on("finish", () => guardRuntime("cache:finish", () => runAsOwnWrite(ensureCacheFresh)));
  runAsOwnWrite(next);
});

/** Route registration order preserves the original monolithic file's order. */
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

if (serveClientDistEnabled()) {
  const clientDir = pinClientDist();
  registerClientDistStatic(app);
  console.log(`static: serving ${clientDir} with SPA fallback (SERVE_CLIENT_DIST=1)`);
}

app.use(terminalErrorHandler);

const server = app.listen(PORT, HOST, () => {
  console.log(`nw-tracker API http://${HOST}:${PORT}`);
  startGlobalSyncScheduler();
  startDemoResetScheduler();
  startDemoArrivals();
  startEventLoopStallLog();
  startLiveMarketQuotesScheduler();
  startDbBackupScheduler();
  startLateDocumentCheck();
  startReminders();
  startConditionTriagePick();
  startDemoMarketPublishJob();
  startDashboardCacheWarmer();
  startCacheCanaryJob();
  startMarketSessionEdges();
  startLiveQuoteExpiry();
  startIngestRunScheduler();
  startIngestMailProbe();
  startJobQueueExecutor();
  startRuntimeErrorsSweep();
  if (usageLogEnabled()) startUsageLogFlusher();
});

// A yield between pieces of long work lasts until the queued connections are in (loopTurn.ts).
watchLoopArrivals(server);

// Idle connections outlive the proxy in front (Render's router, a reverse proxy at home): Node's
// 5 s default closes a connection the proxy is about to reuse, which the visitor sees as a 502.
// headersTimeout must stay above keepAliveTimeout.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;

// SIGTERM / SIGINT: drain, stop the schedulers, flush, checkpoint and close (gracefulShutdown.ts).
installGracefulShutdown(process, {
  closeServer: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  closeAllConnections: () => server.closeAllConnections(),
  stopSchedulers: () => {
    console.log(`shutdown: stopped ${stopAllScheduledJobs()} scheduled jobs`);
    stopCacheCanaryChild();
  },
  flushUsageLog: usageLogEnabled() ? () => void flushUsageLog() : undefined,
  checkpointAndCloseDb: () => {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
  },
  exit: (code) => process.exit(code),
  log: (m) => console.log(m),
});

