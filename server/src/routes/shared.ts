/**
 * Helpers shared by the domain route modules (split out of the former monolithic
 * index.ts). Route URLs and handler bodies are verbatim from that file.
 */
import express from "express";
import { parseEnvFlag } from "nw-tracker-contracts";
import { parseRequestBody } from "nw-tracker-contracts/requests/issues";
import type { z } from "zod";
import { requestExpenseLinkSync, withExpenseLinkSyncDeferred } from "../expenseLinkSync.js";
import { IngestServiceUnavailable } from "../ingestFeeder.js";
import { InputError, writeHandler } from "../inputError.js";
import { isResolvablePortfolioGroupSlug } from "../portfolioGroupTree.js";
import { db } from "../db.js";

export function accountIdFromReq(req: { params: { id?: string } }): number {
  const raw = Number(req.params.id);
  return Number.isFinite(raw) ? raw : NaN;
}

/**
 * A write that can move an expense deposit link (an income mark, a refund, a bill, pieces,
 * a manual expense, a name or a list the category rules read): the links re-sync once it is done — reading the lines never does.
 */
export const linkSyncingWrite = (fn: (req: express.Request, res: express.Response) => void): express.RequestHandler =>
  writeHandler((req, res) =>
    withExpenseLinkSyncDeferred(() => {
      fn(req, res);
      requestExpenseLinkSync();
    })
  );

export function isKnownClassTabGroup(group: string): boolean {
  if (isResolvablePortfolioGroupSlug(group)) return true;
  const ag = db.prepare(`SELECT 1 AS o FROM asset_groups WHERE slug = ?`).get(group) as
    | { o: number }
    | undefined;
  return Boolean(ag);
}

/**
 * A query parameter that names one of `values`: absent (or empty) reads as `fallback`. Any other
 * value answers 400 and returns null — the caller returns; a mistyped value is never read as the
 * default.
 */
export function queryChoice<T extends string>(
  req: express.Request,
  res: express.Response,
  name: string,
  values: readonly T[],
  fallback: T
): T | null {
  const raw = req.query[name];
  if (raw === undefined || raw === "") return fallback;
  if (typeof raw === "string" && (values as readonly string[]).includes(raw)) return raw as T;
  res.status(400).json({ error: `${name} must be one of ${values.join(", ")}` });
  return null;
}

/**
 * An on/off query parameter by the one flag rule (`parseEnvFlag`: 1/true/yes, 0/false/no): absent
 * (or empty) is off. Any other value answers 400 and returns null — the caller returns.
 */
export function queryFlag(req: express.Request, res: express.Response, name: string): boolean | null {
  const raw = req.query[name];
  if (raw === undefined) return false;
  if (typeof raw === "string") {
    try {
      return parseEnvFlag(name, raw) ?? false;
    } catch {
      // Not a flag value: the 400 below.
    }
  }
  res.status(400).json({ error: `${name} must be 1/true/yes or 0/false/no` });
  return null;
}

/**
 * The request body as `schema` (a contracts `requests/` schema) reads it. A body it refuses throws an
 * `InputError` (400) naming the first failing field, which `writeHandler` answers as `{ error }`;
 * the route never casts `req.body` and never re-checks what the schema states.
 */
export function parseBody<S extends z.ZodType>(schema: S, req: express.Request): z.output<S> {
  const r = parseRequestBody(schema, req.body);
  if (!r.ok) throw new InputError(r.error);
  return r.data;
}

/** The ingest service down is a 503 the page words; everything else goes on. */
export function answeringUnavailable(
  fn: (req: express.Request, res: express.Response) => Promise<void>
): (req: express.Request, res: express.Response) => Promise<void> {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof IngestServiceUnavailable && !res.headersSent) {
        res.status(503).json({ error: err.message, reason: "ingest_unavailable" });
        return;
      }
      throw err;
    }
  };
}
