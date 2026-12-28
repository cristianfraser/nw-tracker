import type express from "express";
import { DisplayUnitRequestError, DisplayUnitWithoutRatesError } from "./displayUnits.js";
import { InputError } from "./inputError.js";
import { NoDataYetError } from "./noDataYet.js";
import { reportRuntimeError } from "./runtimeErrors.js";
import { SeriesNotSyncedError } from "./seriesNotSynced.js";
import { CoinCostUnknownError, ForeignCashCostUnknownError, TaxLotCostUnknownError } from "./taxLots.js";
import { usageRoutePattern } from "./usageLog.js";

/**
 * Where a route error happened, for its error signature: the method and the matched route pattern
 * (never the URL with its ids); a request no route matched says so.
 */
export function routeErrorSite(req: Pick<express.Request, "method" | "baseUrl" | "route">): string {
  return `${req.method} ${usageRoutePattern(req as express.Request) ?? "(no route)"}`;
}

/**
 * An error the client caused, answered with its own 4xx: not a server error, never recorded. That
 * is the app's request errors and any error carrying a 4xx `status` / `statusCode` (a body the JSON
 * parser refused, an aborted upload).
 */
export function isClientError(err: unknown): boolean {
  if (err instanceof DisplayUnitRequestError || err instanceof InputError) return true;
  if (typeof err !== "object" || err == null) return false;
  const status = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
  return typeof status === "number" && status >= 400 && status < 500;
}

/**
 * The last middleware: a route throw (or rejection) answers JSON instead of Express's HTML stack
 * page, and the process stays up. A request the user can fix, thrown outside `writeHandler` (a
 * display unit, a route's `parseBody`, a documents request), answers its own status; a rate series
 * the install never synced answers 409 `series_not_synced` (`seriesNotSynced.ts`), a display unit it
 * holds no rates of 409 `unit_without_rates` (`displayUnits.ts`), a page with nothing to work from yet 409
 * `no_data_yet` (`noDataYet.ts`), a result asked
 * of shares whose purchase is not on file, or of foreign currency held before the first document, 409
 * `cost_basis_unknown` (`taxLots.ts`; the latter with its `currency`); anything else
 * 500, recorded as a server error (`error:<signature>`, runtimeErrors.ts).
 */
export function terminalErrorHandler(
  err: unknown,
  req: express.Request,
  res: express.Response,
  _next: express.NextFunction
): void {
  const msg = err instanceof Error ? err.message : String(err);
  // A rate series never synced is the install's state, not a server error: said, never recorded.
  if (err instanceof SeriesNotSyncedError) {
    console.error(`[api] ${routeErrorSite(req)}: ${msg}`);
    if (!res.headersSent) res.status(409).json({ error: msg, code: "series_not_synced", series: err.series });
    return;
  }
  if (err instanceof NoDataYetError) {
    console.error(`[api] ${routeErrorSite(req)}: ${msg}`);
    if (!res.headersSent) res.status(409).json({ error: msg, code: "no_data_yet", reason: err.reason });
    return;
  }
  // A sale of shares whose purchase is not on file, or foreign currency used whose cost nobody stated: the figure waits for that purchase, said, never recorded.
  if (err instanceof TaxLotCostUnknownError) {
    console.error(`[api] ${routeErrorSite(req)}: ${msg}`);
    if (!res.headersSent) res.status(409).json({ error: msg, code: "cost_basis_unknown", account: err.accountName, date: err.date, units: err.units, ...(err instanceof ForeignCashCostUnknownError ? { currency: err.currency, ...(err.waits ? { waits: true } : {}) } : {}), ...(err instanceof CoinCostUnknownError ? { coins: true } : {}) });
    return;
  }
  if (isClientError(err)) {
    console.error(`[api] route error: ${msg}`);
  } else {
    reportRuntimeError(routeErrorSite(req), err);
  }
  if (res.headersSent) return;
  if (err instanceof DisplayUnitRequestError || err instanceof InputError) {
    res.status(err.status).json({ error: msg, ...(err instanceof DisplayUnitWithoutRatesError ? { code: err.code, unit: err.unit } : {}) });
    return;
  }
  res.status(500).json({ error: msg });
}
