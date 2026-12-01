import { describe, expect, it } from "vitest";
import { API_VERSION_HEADER } from "nw-tracker-contracts/dto/apiConstants";
import { apiVersionMiddleware } from "./apiVersion.js";

/** Runs the middleware on an Express-shaped double: method, path, `get(header)` and status().json(). */
function run(method: string, path: string, sentVersion: string | undefined) {
  let nexted = false;
  let statusCode: number | null = null;
  let body: unknown = null;
  const req = {
    method,
    path,
    get: (name: string) => (name.toLowerCase() === API_VERSION_HEADER ? sentVersion : undefined),
  };
  const res = {
    status(code: number) {
      statusCode = code;
      return { json: (payload: unknown) => void (body = payload) };
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  apiVersionMiddleware(7)(req as any, res as any, () => void (nexted = true));
  return { nexted, statusCode, body };
}

describe("apiVersionMiddleware", () => {
  it("serves a client built for the server's version", () => {
    expect(run("GET", "/api/dashboard/page-bundle", "7").nexted).toBe(true);
    expect(run("POST", "/api/movements", "7").nexted).toBe(true);
  });

  it("refuses a client built for another version, reads and writes alike, naming the served version", () => {
    for (const [method, sent] of [
      ["GET", "6"],
      ["POST", "6"],
      ["GET", "8"],
      ["GET", "not-a-version"],
    ] as const) {
      const r = run(method, "/api/movements", sent);
      expect(r.nexted, `${method} ${sent}`).toBe(false);
      expect(r.statusCode).toBe(409);
      expect(r.body).toEqual({ error: "client_outdated", api_version: 7 });
    }
  });

  it("passes a request that names no version (curl, ingest, the deploy agent)", () => {
    expect(run("POST", "/api/ingest/batch", undefined).nexted).toBe(true);
    expect(run("GET", "/api/health", undefined).nexted).toBe(true);
  });

  it("passes a CORS preflight and the SPA document whatever they carry", () => {
    expect(run("OPTIONS", "/api/movements", "6").nexted).toBe(true);
    expect(run("GET", "/flows", "6").nexted).toBe(true);
  });
});
