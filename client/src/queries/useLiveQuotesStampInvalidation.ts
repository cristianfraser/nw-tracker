import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { noteServedClientBuild } from "../clientBuild";
import { openLiveChartWindow } from "../liveChartCadence";
import { queryReadsMovedPrice } from "../liveInputs";
import { queryKeys } from "./keys";

const STAMP_POLL_MS = 5_000;

/**
 * Refetch server data when the live prices move or the database takes a write. The server
 * publishes a stamp as soon as it writes a moved price or applies a logged write
 * (`GET /api/live-quotes/stamp`), and with `?since=` the stamp this client last saw it also says
 * what moved since: tickers, the dollar, the sync dimming, a data write — or everything, when it
 * cannot tell. On a price move only the queries whose response read something that moved are
 * invalidated (`queryReadsMovedPrice`, from each response's `X-Live-Inputs`); a data write
 * invalidates every query (no response names the rows it read), so an import the ingest service
 * wrote reaches an open tab within one poll. Active queries refetch in place, the rest on next
 * mount, and one without known inputs always does.
 *
 * Polled every 5 s: prices come from Yahoo's stream (2026-11-04), a holding written when it
 * really moves, writes at least 5 s apart, so each stamp carries only the holdings that moved
 * and only their cells flash. The poll stops while the tab is hidden (react-query's default)
 * and the first stamp seen only sets the baseline.
 */
export function useLiveQuotesStampInvalidation() {
  const queryClient = useQueryClient();
  const seen = useRef<string | null | undefined>(undefined);
  const { data } = useQuery({
    queryKey: queryKeys.liveQuotesStamp(),
    queryFn: () => api.liveQuotesStamp(seen.current ?? null),
    refetchInterval: STAMP_POLL_MS,
    staleTime: 0,
  });
  const stamp = data?.stamp;
  const moves = data?.moves ?? null;
  const clientBuild = data?.client_build;
  useEffect(() => noteServedClientBuild(clientBuild), [clientBuild]);
  useEffect(() => {
    if (stamp === undefined) return;
    const previous = seen.current;
    seen.current = stamp;
    if (previous === undefined || stamp === previous || moves == null) return;
    // Anything but a price move reaches the charts at once (`liveChartCadence.ts`).
    if (moves.all || moves.data || moves.mode) openLiveChartWindow();
    void queryClient.invalidateQueries({
      predicate: (q) =>
        q.queryKey[0] !== queryKeys.liveQuotesStamp()[0] && queryReadsMovedPrice(q.state.data, moves),
    });
  }, [stamp, moves, queryClient]);
}
