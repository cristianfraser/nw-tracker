import type { RequestHandler } from "express";
import { API_VERSION, API_VERSION_HEADER, CLIENT_OUTDATED_ERROR } from "nw-tracker-contracts/dto/apiConstants";
import { isApiPath } from "./requestContext.js";

/**
 * Refuses an `/api` request from a client built for another API version (`API_VERSION`,
 * contracts `apiConstants.ts`): 409 `{ error: "client_outdated", api_version }`, before any route
 * runs, so an open tab still running the client of before a breaking deploy neither reads a shape
 * it cannot parse nor writes a body the server would misread; the client reloads on it.
 *
 * A request without the header passes: only the app's client sends it (curl, the ingest service,
 * the deploy agent and scripts do not). A CORS preflight carries no header value and passes too.
 */
export function apiVersionMiddleware(serverVersion: number = API_VERSION): RequestHandler {
  const expected = String(serverVersion);
  return (req, res, next) => {
    if (req.method === "OPTIONS" || !isApiPath(req.path)) {
      next();
      return;
    }
    const sent = req.get(API_VERSION_HEADER);
    if (sent == null || sent === expected) {
      next();
      return;
    }
    res.status(409).json({ error: CLIENT_OUTDATED_ERROR, api_version: serverVersion });
  };
}
