import { QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@crfrsr/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "./i18n";
import App from "./App";
// @crfrsr/ui: shared reset + token defaults + component styles, before the
// app's own CSS so app rules win. The library reset is the single reset for
// all crfrsr apps.
import "@crfrsr/ui/reset.css";
import "@crfrsr/ui/tokens.css";
import "@crfrsr/ui/styles.css";
import "./index.css";
import { AppErrorBoundary } from "./components/ui/AppErrorBoundary";
import { queryClient } from "./queryClient";
import { waitForSidebarNav } from "./queries/hooks";
import { nwTrackerTheme } from "./theme";
import { BOOT_THEME_FONT_WAIT_MS, loadThemeFonts, readInitialAppTheme } from "./themePreference";
import { installVersionConsoleHelper } from "./version";
import { mountDevPanel } from "./devPanel";
import { DEMO_BUILD } from "./dashboardPath";
import { startDemoInteractionLog } from "./demoInteractionLog";
import { IN_ABOUT_PREVIEW } from "./aboutPreviewFrame";
import { installDrawnScrollbars } from "./scrollbars/drawnScrollbars";
import { installPointerFeedback, pointerFeedback } from "./pointerFeedback";
import { followPointerFeedback } from "./listSelection";

installVersionConsoleHelper();
mountDevPanel();
installDrawnScrollbars();
installPointerFeedback();
followPointerFeedback(pointerFeedback, document);
// The About page's framed preview is not a visit (`aboutPreviewFrame.ts`).
if (DEMO_BUILD && !IN_ABOUT_PREVIEW) startDemoInteractionLog();

/** Longest the first render waits for the nav tree (`waitForSidebarNav`). */
const BOOT_NAV_WAIT_MS = 500;

// The stored theme's fonts too (`index.html` preloads them), so the first frame's text is not
// laid out in a fallback font and then again in the theme's.
void Promise.all([
  waitForSidebarNav(queryClient, BOOT_NAV_WAIT_MS),
  loadThemeFonts(readInitialAppTheme(), BOOT_THEME_FONT_WAIT_MS),
]).then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AppErrorBoundary>
        <ThemeProvider theme={nwTrackerTheme} skipBodyFontFamily skipBodyColors>
          <QueryClientProvider client={queryClient}>
            <BrowserRouter
              future={{
                v7_startTransition: true,
                v7_relativeSplatPath: true,
              }}
            >
              <App />
            </BrowserRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </AppErrorBoundary>
    </StrictMode>
  );
});
