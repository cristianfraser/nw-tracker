/**
 * Browser storage keys no client reads any more, removed once at boot: global prefs that went
 * per-surface, the old fx cache, the payload caches (every `nw:cache:` key: no payload is stored
 * in the browser now, each page start is a cold start), the credit card's per-purchase schedule
 * offsets and the number-flow mount seeds.
 */
const RETIRED_KEYS = [
  "nw-tracker.metricsPeriod",
  "nw-tracker.timeRange",
  "nw-tracker.chartGranularity",
  "nw:fx-latest-v1",
];

const RETIRED_PREFIXES = [
  "nw:cache:",
  "nw:dashboard-nav-snapshot-v",
  "nw:sidebar-nav-v",
  "nw:group-shell-v",
  "nw:panel-cache:",
  "nw-credit-card-extra-offsets:",
  "nw:numberFlowMount:",
];

export function sweepRetiredStorage(): void {
  try {
    for (const k of RETIRED_KEYS) localStorage.removeItem(k);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k != null && RETIRED_PREFIXES.some((p) => k.startsWith(p))) localStorage.removeItem(k);
    }
  } catch {
    /* ignore */
  }
}
