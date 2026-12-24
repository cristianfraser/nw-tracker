/** FX (mid + bid/ask), market series/ticker, watchlist. Split verbatim from index.ts; paths unchanged. */
import express from "express";
import { fxBidAskGapsByYear, listFxBidAskGaps, upsertManualFxBidAskRow } from "../fxBidAskGaps.js";
import { getRatesGlancePayload } from "../ratesPage.js";
import { db } from "../db.js";
import { enterManualObservado } from "../bcentralObservado.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { getMarketSeriesPayload } from "../marketSeries.js";
import { getMarketTickerPayload } from "../marketTicker.js";
import { liveQuoteMovesSince, liveQuotesStamp } from "../liveQuotesStamp.js";
import { servedClientBuildId } from "../clientBuild.js";
import {
  addManualWatchlistTickerFromYahoo,
  deleteManualWatchlistRow,
  getWatchlistPayload,
  patchWatchlistRow,
  searchWatchlistSymbols,
  WatchlistSymbolLookupError,
} from "../watchlist.js";
import { parseBody } from "./shared.js";
import { writeHandler } from "../inputError.js";
import { ensureCacheFresh, publishLiveInputChange } from "../cacheRegistry.js";
import {
  fxBidAskUpsertSchema,
  fxUpsertSchema,
  observadoManualSchema,
  watchlistAddSchema,
  watchlistRowPatchSchema,
} from "nw-tracker-contracts/requests/market";
import { offHoursPricesSettingSchema } from "nw-tracker-contracts/requests/settings";
import { offHoursPricesEnabled, setOffHoursPricesSetting } from "../offHoursPrices.js";
import { deploymentProfile } from "../config.js";
import { requestDisplayUnit } from "../displayUnits.js";

/**
 * The `source` of a watchlist row, or null when there is none: the two things about a row a
 * request can get wrong (an id that does not exist, a built-in row asked to be deleted), checked
 * here so that anything `watchlist.ts` throws afterwards is a 500.
 */
function watchlistRowSource(id: number): string | null {
  const row = db.prepare(`SELECT source FROM market_display_series WHERE id = ?`).get(id) as
    | { source: string }
    | undefined;
  return row?.source ?? null;
}

export function registerMarketRoutes(app: express.Express): void {
app.get("/api/fx/latest", (_req, res) => {
  const row = db
    .prepare(`SELECT date, clp_per_usd FROM fx_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`)
    .get(chileCalendarTodayYmd()) as { date: string; clp_per_usd: number } | undefined;
  res.json(row ?? null);
});

app.get("/api/fx/bid-ask/gaps", (_req, res) => {
  res.json(fxBidAskGapsByYear(listFxBidAskGaps()));
});

/** Upsert directional FX: body { date, buy_clp_per_usd, sell_clp_per_usd } */
app.post("/api/fx/bid-ask", writeHandler((req, res) => {
  // Everything the write checks is the schema's; a throw from here on is a 500.
  const { date, buy_clp_per_usd, sell_clp_per_usd } = parseBody(fxBidAskUpsertSchema, req);
  const row = upsertManualFxBidAskRow(date, buy_clp_per_usd, sell_clp_per_usd);
  res.json({ ok: true, row });
}));

app.get("/api/fx", (_req, res) => {
  const rows = db
    .prepare(`SELECT date, clp_per_usd FROM fx_daily ORDER BY date DESC LIMIT 365`)
    .all();
  res.json({ rates: rows });
});

/** Upsert FX: body { date: 'YYYY-MM-DD', clp_per_usd: number } */
app.post("/api/fx", writeHandler((req, res) => {
  const { date, clp_per_usd } = parseBody(fxUpsertSchema, req);
  db.prepare(
    `INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, ?)
     ON CONFLICT(date) DO UPDATE SET clp_per_usd = excluded.clp_per_usd`
  ).run(date, clp_per_usd);
  res.json({ ok: true });
}));

/** One day's dólar observado entered by hand, for a day with no row: body { date, clp_per_usd }. */
app.post("/api/fx/observado/manual", writeHandler((req, res) => {
  const { date, clp_per_usd } = parseBody(observadoManualSchema, req);
  enterManualObservado(date, clp_per_usd, chileCalendarTodayYmd());
  res.json({ ok: true });
}));

/** Upsert UF (CLF): body { date: 'YYYY-MM-DD', clp_per_uf: number } CLP per 1 UF */
app.get("/api/market-series", (req, res) => {
  res.json(getMarketSeriesPayload(requestDisplayUnit(req.query, { surface: "/api/market-series" })));
});

// The rates page's glances (today's value and change per pair and per instrument); reads live rates.
app.get("/api/rates/glance", (req, res) => {
  res.json(getRatesGlancePayload(new Date(), requestDisplayUnit(req.query, { surface: "/api/rates/glance" })));
});

// When the live prices last moved or the database took a logged write (published once the
// dashboard caches carry them); the client polls it and refetches on change. In-process state only — `null` until a poll moves a price.
// `?since=<stamp the client saw>`: also what moved since then (null when nothing did).
// `client_build`: the client build this server serves (null when it serves none), so an open
// tab running an older one reloads (client/src/clientBuild.ts).
app.get("/api/live-quotes/stamp", (req, res) => {
  // Applies a write another connection made (the ingest service, a script) first, so it is
  // announced on this poll even when no other request has read the caches since.
  ensureCacheFresh();
  const since = typeof req.query.since === "string" ? req.query.since : null;
  res.json({
    stamp: liveQuotesStamp(),
    moves: liveQuoteMovesSince(since),
    client_build: servedClientBuildId(),
  });
});

// The off-hours prices setting (docs/off-hours-prices-plan.md): whether NYSE stocks read their
// latest pre-market, post-market or overnight trade while the regular session is closed.
// `available` is false on the demo, which always reads the official close (and refuses the PUT).
app.get("/api/settings/off-hours-prices", (_req, res) => {
  res.json({ enabled: offHoursPricesEnabled(), available: !deploymentProfile().demo });
});

// A switch drops nothing: the cache keys carry the mode (`cacheKeyVariantSuffix`), and the
// published `mode` move refetches what read it in every tab.
app.put("/api/settings/off-hours-prices", writeHandler((req, res) => {
  if (deploymentProfile().demo) {
    res.status(403).json({ error: "demo_read_only" });
    return;
  }
  const { enabled } = parseBody(offHoursPricesSettingSchema, req);
  const now = new Date();
  setOffHoursPricesSetting(enabled, now);
  publishLiveInputChange(now.toISOString(), { mode: true });
  res.json({ enabled: offHoursPricesEnabled(), available: !deploymentProfile().demo });
}));

// `?unit=<core currency>` returns values and changes in that unit (the app's display unit); default CLP.
app.get("/api/market-ticker", (req, res) => {
  const unit = requestDisplayUnit(req.query, { surface: "/api/market-ticker" });
  res.json(getMarketTickerPayload(new Date(), unit));
});

// DB-only: history depth is maintained by the live-quotes scheduler, never on request.
app.get("/api/watchlist", (req, res) => {
  const unit = requestDisplayUnit(req.query, { surface: "/api/watchlist" });
  res.json(getWatchlistPayload(new Date(), unit));
});

app.patch("/api/watchlist/:id", writeHandler((req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid id" });
    return;
  }
  const body = parseBody(watchlistRowPatchSchema, req);
  const patch: { show_in_marquee?: number; sort_order?: number } = {};
  if (body.show_in_marquee != null) patch.show_in_marquee = body.show_in_marquee;
  if (body.sort_order != null) patch.sort_order = body.sort_order;
  if (watchlistRowSource(id) == null) {
    res.status(400).json({ error: `watchlist row ${id} not found` });
    return;
  }
  res.json(patchWatchlistRow(id, patch));
}));

// The two Yahoo calls on a request path: the user's own typing and add, never a display read.
app.get(
  "/api/watchlist/search",
  async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!q) {
      res.json({ results: [] });
      return;
    }
    try {
      res.json({ results: await searchWatchlistSymbols(q) });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : "watchlist_search_failed" });
    }
  }
);

// A malformed symbol is an `InputError` → 400, one already listed → 409; a symbol Yahoo does not
// describe (unknown, no price, a currency without rates, Yahoo down) → 502; a failing add is a 500.
app.post(
  "/api/watchlist",
  writeHandler(async (req, res) => {
    const { ticker } = parseBody(watchlistAddSchema, req);
    try {
      res.status(201).json(await addManualWatchlistTickerFromYahoo(ticker));
    } catch (e) {
      if (!(e instanceof WatchlistSymbolLookupError)) throw e;
      res.status(502).json({ error: e.message });
    }
  })
);

app.delete("/api/watchlist/:id", (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid id" });
    return;
  }
  const source = watchlistRowSource(id);
  if (source == null) {
    res.status(400).json({ error: `watchlist row ${id} not found` });
    return;
  }
  if (source !== "manual") {
    res.status(400).json({ error: "only manual watchlist rows can be deleted" });
    return;
  }
  deleteManualWatchlistRow(id);
  res.json({ ok: true });
});

}
