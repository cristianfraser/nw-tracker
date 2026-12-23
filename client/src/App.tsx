import { Suspense, type ComponentType, type ReactElement } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { StableNavigateProvider } from "./stableNavigate";
import { AppSidebar } from "./components/layout/AppSidebar";
import { DataColorSheet } from "./DataColorSheet";
import { MobileNavDrawer } from "./components/layout/MobileNavDrawer";
import { MarketTickerPanel } from "./components/layout/MarketTickerPanel";
import { MortgageUfReminderToast } from "./components/layout/MortgageUfReminderToast";
import { DisplayPreferencesProvider, useDisplayPreferences } from "./context/DisplayPreferencesContext";
import { RouteErrorBoundary } from "./components/ui/RouteErrorBoundary";
import { useUsagePageTiming } from "./usagePageTiming";
import { useChileDayRolloverInvalidation } from "./queries/useChileDayRolloverInvalidation";
import { useLiveQuotesStampInvalidation } from "./queries/useLiveQuotesStampInvalidation";
import { useReloadOnNewClientBuild } from "./clientBuild";
import { useDocumentTitleFromH1 } from "./useDocumentTitleFromH1";
import { useScrollMemory } from "./useScrollMemory";
import { useUiSoundListeners } from "./uiSoundListeners";
import { useTitleTooltips } from "./titleTooltip";
import { useFaviconFromRoute } from "./useFaviconFromRoute";
import { VISIBLE_PANEL_SUBROUTES, type PanelSubrouteSlug } from "./pages/panel/panelSubroutes";
import { DashboardPage } from "./pages/DashboardPage";
import { GroupInfoPage } from "./pages/GroupInfoPage";
import { LiabilitiesGroupPage } from "./pages/LiabilitiesGroupPage";
import { MortgageGroupPage } from "./pages/MortgageGroupPage";
import { RealEstateGroupPage } from "./pages/RealEstateGroupPage";
import { LiabilitiesPage } from "./pages/LiabilitiesPage";
import { AccountDetailPage } from "./pages/AccountDetailPage";
import { FlowsLayout } from "./pages/FlowsLayout";
import { ControlPanelLayout } from "./pages/panel/ControlPanelLayout";
// Eager: a «not found» view marks itself in the usage log while rendering (usagePageTiming.ts).
import { NotFoundPage } from "./pages/NotFoundPage";
import { PrivacyPage } from "./pages/PrivacyPage";
import { DemoHomePage } from "./pages/DemoHomePage";
import { DASHBOARD_ALIAS_PATH, DEMO_BUILD, isAboutPathname } from "./dashboardPath";
import { useDemoDashboardMovingIn } from "./demoTickerGate";
import { IN_ABOUT_PREVIEW, reportAboutPreviewReady } from "./aboutPreviewFrame";
import { DashboardNoticesContext, DashboardStripReadyContext } from "./dashboardFold";
import { DemoTour, DEMO_TOUR_ENABLED } from "./components/layout/DemoTour";
import { lazyChunk, lazyComponent, useIdleChunkPrefetch } from "./lazyChunks";

// Code splitting. The pages a session opens first — dashboard, group, liabilities and account
// pages, and the flows and panel layouts — are in the main bundle, so a document load paints
// the page's own layout at once, never a loading text. The chart engine they would drag in
// (recharts) is one lazy chunk their charts load behind a frame (components/charts/lazyCharts.tsx).
// Every other page is its own chunk, and all chunks are prefetched in idle time after the first
// paint (lazyChunks.ts). Pages use named exports, hence the remapping.
const lazyPage = <T extends Record<string, unknown>, K extends keyof T>(
  load: () => Promise<T>,
  name: K
) => lazyComponent(lazyChunk(load), (module) => module[name] as ComponentType);

const DepositsPage = lazyPage(() => import("./pages/DepositsPage"), "DepositsPage");
const DepositsReconciliationPage = lazyPage(
  () => import("./pages/DepositsReconciliationPage"),
  "DepositsReconciliationPage"
);
const ExpensesPage = lazyPage(() => import("./pages/ExpensesPage"), "ExpensesPage");
const RealEstateExpensesPage = lazyPage(
  () => import("./pages/RealEstateExpensesPage"),
  "RealEstateExpensesPage"
);
const GroceriesPage = lazyPage(() => import("./pages/GroceriesPage"), "GroceriesPage");
const FlowsOverviewPage = lazyPage(() => import("./pages/FlowsOverviewPage"), "FlowsOverviewPage");
const FlowsPlPage = lazyPage(() => import("./pages/FlowsPlPage"), "FlowsPlPage");
const IncomePage = lazyPage(() => import("./pages/IncomePage"), "IncomePage");
const AccountsPanelPage = lazyPage(() => import("./pages/panel/AccountsPanelPage"), "AccountsPanelPage");
const ActivityPage = lazyPage(() => import("./pages/panel/ActivityPage"), "ActivityPage");
const FixReviewPage = lazyPage(() => import("./pages/panel/FixReviewPage"), "FixReviewPage");
const DocumentsPage = lazyPage(() => import("./pages/panel/DocumentsPage"), "DocumentsPage");
const SettingsPage = lazyPage(() => import("./pages/panel/SettingsPage"), "SettingsPage");
const BrokerCatalogsPage = lazyPage(() => import("./pages/panel/BrokerCatalogsPage"), "BrokerCatalogsPage");
const MirrorPairsPanelPage = lazyPage(
  () => import("./pages/panel/MirrorPairsPanelPage"),
  "MirrorPairsPanelPage"
);
const UsagePanelPage = lazyPage(() => import("./pages/panel/UsagePanelPage"), "UsagePanelPage");
/** One element per master panel subroute — TS errors here when panelSubroutes.ts grows. */
const PANEL_SUBROUTE_ELEMENTS: Record<PanelSubrouteSlug, ReactElement> = {
  activity: <ActivityPage />,
  accounts: <AccountsPanelPage />,
  documents: <DocumentsPage />,
  "mirror-pairs": <MirrorPairsPanelPage />,
  catalogs: <BrokerCatalogsPage />,
  usage: <UsagePanelPage />,
  settings: <SettingsPage />,
};

const RatesPage = lazyPage(() => import("./pages/RatesPage"), "RatesPage");
const ProjectionsPage = lazyPage(() => import("./pages/ProjectionsPage"), "ProjectionsPage");
const CalendarPage = lazyPage(() => import("./pages/CalendarPage"), "CalendarPage");
const TaxReturnPage = lazyPage(() => import("./pages/TaxReturnPage"), "TaxReturnPage");
const WealthPercentilePage = lazyPage(
  () => import("./pages/WealthPercentilePage"),
  "WealthPercentilePage"
);
const WatchlistPage = lazyPage(() => import("./pages/WatchlistPage"), "WatchlistPage");

// What `/` and `/dashboard` show. Inside the About page's own preview there is no About page: the
// dashboard alone, without its activity banner, which says when its cards are real
// (aboutPreviewFrame.ts).
const HOME_ELEMENT = IN_ABOUT_PREVIEW ? (
  <DashboardStripReadyContext.Provider value={reportAboutPreviewReady}>
    <DashboardNoticesContext.Provider value={false}>
      <DashboardPage />
    </DashboardNoticesContext.Provider>
  </DashboardStripReadyContext.Provider>
) : DEMO_BUILD ? (
  <DemoHomePage />
) : (
  <DashboardPage />
);

export default function App() {
  return (
    <StableNavigateProvider>
      <DisplayPreferencesProvider>
        <AppTree />
      </DisplayPreferencesProvider>
    </StableNavigateProvider>
  );
}

/**
 * Polls the live-quotes stamp and refetches what read a moved price. A component of its own that
 * renders nothing: the stamp changes on every price move, and held by `AppTree` each change
 * re-rendered the whole app before any refetched figure arrived.
 */
function LiveQuotesStampWatcher() {
  useLiveQuotesStampInvalidation();
  return null;
}

/**
 * The whole tree lives inside a context consumer: a display-preference change
 * (e.g. decimal separator) re-renders it top-down, so plain format helpers
 * re-run everywhere without remounting anything (no loading flash, state kept).
 */
function AppTree() {
  const { uiSounds } = useDisplayPreferences();
  // Sounds of a theme that has them: link presses, expanders, the unread count.
  useUiSoundListeners(uiSounds);
  // In a theme that draws them itself, `title` attributes open the app's tooltip box.
  useTitleTooltips();
  // A new route opens at the top; one visited earlier in this page load, where it was left.
  useScrollMemory();
  // Refetch day-baked payloads right after Chile midnight instead of waiting out staleTime.
  useChileDayRolloverInvalidation();
  return IN_ABOUT_PREVIEW ? <BareShell /> : <AppShell />;
}

/**
 * The About page's framed preview (`aboutPreviewFrame.ts`): the page alone. No sidebar, ticker,
 * toast or tour, and none of the visit's own work (usage report, reload onto a new build, chunk
 * prefetch, tab title and icon): anything added to the app around its pages goes in `AppShell`.
 */
function BareShell() {
  return (
    <div className="layout layout--bare">
      <LiveQuotesStampWatcher />
      <DataColorSheet />
      <div className="layout-main">
        <div className="content">
          <PageRoutes />
        </div>
      </div>
    </div>
  );
}

function AppShell() {
  // Tab title follows the page heading.
  useDocumentTitleFromH1();
  // Tab icon follows the route (bucket/account color halves, flows/settings shapes).
  useFaviconFromRoute();
  // Usage log: route visits and how long their queries took to settle (the public demo's
  // anonymous pageviews too; the server ignores it on instances whose log is off).
  useUsagePageTiming();
  // After a deploy, reload onto the new client build at the next navigation (or when hidden).
  useReloadOnNewClientBuild();
  // Import the lazy chunks (charts first, then the other pages) once the browser is idle.
  useIdleChunkPrefetch();
  // The demo's About page (`/`) shows no ticker; opening the dashboard from it mounts the ticker
  // once the dashboard has moved into place (demoTickerGate.ts). Its strip stays reserved.
  const { pathname } = useLocation();
  const demoDashboardMovingIn = useDemoDashboardMovingIn();
  const showTicker = !isAboutPathname(pathname) && !demoDashboardMovingIn;

  return (
    <div className="layout layout--with-sidebar">
      <LiveQuotesStampWatcher />
      <DataColorSheet />
      <MobileNavDrawer>
        <AppSidebar />
      </MobileNavDrawer>
      {showTicker ? <MarketTickerPanel /> : null}
      <MortgageUfReminderToast />
      <DemoTour />
      <div className="layout-main">
        <div className="content">
          <PageRoutes />
        </div>
      </div>
    </div>
  );
}

/** The routed page, the same in both shells. */
function PageRoutes() {
  return (
    <RouteErrorBoundary>
    {/* Blank, and reached only by a direct load of a lazy page's URL before its chunk arrives:
        an in-app navigation is a transition (v7_startTransition) that keeps the previous
        page meanwhile, and once the idle prefetch has run nothing suspends at all. */}
    <Suspense fallback={null}>
    <Routes>
      {/* The demo's `/` (About) and `/dashboard` are one page that keeps the dashboard
          mounted across both (DemoHomePage); elsewhere both addresses are the dashboard. */}
      <Route path="/" element={HOME_ELEMENT} />
      <Route path={DASHBOARD_ALIAS_PATH} element={HOME_ELEMENT} />
      <Route path="/inversiones/*" element={<GroupInfoPage />} />
      <Route path="/cash_eqs/*" element={<GroupInfoPage />} />
      <Route path="/real_estate" element={<RealEstateGroupPage />} />
      <Route path="/liabilities" element={<LiabilitiesPage />} />
      <Route path="/liabilities/mortgage" element={<MortgageGroupPage />} />
      <Route path="/liabilities/:subgroup" element={<LiabilitiesGroupPage />} />
      <Route path="/flows" element={<FlowsLayout />}>
        <Route index element={<FlowsOverviewPage />} />
        <Route path="income" element={<IncomePage />} />
        <Route path="expenses" element={<ExpensesPage />} />
        <Route path="expenses/real_estate" element={<RealEstateExpensesPage />} />
        <Route path="expenses/real_estate/:accountSlug" element={<RealEstateExpensesPage />} />
        <Route path="expenses/groceries" element={<GroceriesPage />} />
        <Route path="deposits" element={<DepositsPage />} />
        <Route path="deposits/reconciliation" element={<DepositsReconciliationPage />} />
        <Route path="pl" element={<FlowsPlPage />} />
      </Route>
      <Route path="/rates" element={<RatesPage />} />
      <Route path="/calendar" element={<CalendarPage />} />
      <Route path="/projections" element={<ProjectionsPage />} />
      <Route path="/wealth-percentile" element={<WealthPercentilePage />} />
      <Route path="/tax-return" element={<TaxReturnPage />} />
      <Route path="/watchlist" element={<WatchlistPage />} />
      <Route path="/panel" element={<ControlPanelLayout />}>
        <Route index element={<Navigate to="activity" replace />} />
        {VISIBLE_PANEL_SUBROUTES.map((route) => (
          <Route
            key={route.slug}
            path={route.slug}
            element={PANEL_SUBROUTE_ELEMENTS[route.slug]}
          />
        ))}
        <Route path="activity/fixes/:findingId" element={<FixReviewPage />} />
      </Route>
      <Route path="/account/:id" element={<AccountDetailPage />} />
      {DEMO_TOUR_ENABLED ? <Route path="/privacy" element={<PrivacyPage />} /> : null}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
    </Suspense>
    </RouteErrorBoundary>
  );
}
