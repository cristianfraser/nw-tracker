/**
 * Buda's API, read only (https://api.buda.com). The one request it can make is a GET with no body: there is no method
 * to choose and nothing to send, so no order, withdrawal or address can come out of it whatever the key allows.
 *
 * A request is signed with HMAC-SHA384 of «GET <path with its query> <nonce>», and the nonce must grow with each one of
 * the key. Lists are read whole, 300 a page. Only what passes by itself is tried again: no answer, a 5xx, and a 429 after
 * the minute its limit counts; each try is signed anew.
 *
 * The key, the secret and the signature go into the request's headers and nowhere else: an error names the endpoint and the
 * status, never the request, its cause or the body of an answer (which holds amounts and addresses).
 */
import { createHmac } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { log } from "../log.js";
import { ClassifiedStepError } from "../stepFailure.js";

export const BUDA_API_ORIGIN = "https://www.buda.com";
const API_PATH = "/api/v2";
const PER_PAGE = 300;
/** The key's limit is 375 requests a minute. */
const REQUEST_GAP_MS = 200;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_AFTER_MS = [2_000, 10_000, 30_000] as const;
/** The limits count by the minute. */
const RATE_LIMIT_WAIT_MS = 61_000;
/** A list that grows while its pages are read is read again. */
const LIST_READS = 3;

export type BudaCredentials = { key: string; secret: string };
export type BudaDeps = { fetch: (url: string, init: RequestInit) => Promise<Response>; wait: (ms: number) => Promise<unknown>; now: () => number };
const DEPS: BudaDeps = { fetch: (url, init) => fetch(url, init), wait, now: Date.now };

/** An answer that is not what the documentation says: nothing of it is used. */
export class BudaShapeError extends Error {
  constructor(where: string, what: string) {
    super(`Buda ${where}: the answer is not what its documentation says (${what})`);
    this.name = "BudaShapeError";
  }
}

export function budaSignature(secret: string, path: string, nonce: string): string {
  return createHmac("sha384", secret).update(`GET ${path} ${nonce}`).digest("hex");
}

const metaSchema = z.object({ current_page: z.number().int(), total_count: z.number().int().nonnegative(), total_pages: z.number().int().nonnegative() });

export type BudaReader = {
  /** The object at `endpoint` («balances»). */
  one<S extends z.ZodType>(endpoint: string, schema: S): Promise<z.output<S>>;
  /** Every item of a paged list, which its answer holds under `name`. */
  all<S extends z.ZodType<{ id: string | number }>>(endpoint: string, name: string, item: S): Promise<z.output<S>[]>;
};

export function budaReader(credentials: BudaCredentials, deps: BudaDeps = DEPS): BudaReader {
  let lastNonce = 0;
  let lastRequestAt: number | null = null;
  const nextNonce = (): string => {
    lastNonce = Math.max(deps.now() * 1000, lastNonce + 1);
    return String(lastNonce);
  };

  /** One try: the parsed JSON, or why to try again. */
  async function attempt(endpoint: string, path: string): Promise<{ body: unknown } | { again: string; afterMs: number | null }> {
    const pause = lastRequestAt === null ? 0 : lastRequestAt + REQUEST_GAP_MS - deps.now();
    if (pause > 0) await deps.wait(pause);
    lastRequestAt = deps.now();
    const nonce = nextNonce();
    let status: number;
    let text: string;
    try {
      const res = await deps.fetch(BUDA_API_ORIGIN + path, {
        method: "GET",
        // A redirect would carry the signed headers to wherever it points.
        redirect: "manual",
        headers: { Accept: "application/json", "X-SBTC-APIKEY": credentials.key, "X-SBTC-NONCE": nonce, "X-SBTC-SIGNATURE": budaSignature(credentials.secret, path, nonce) },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = res.status;
      text = await res.text();
    } catch {
      // What was thrown may quote a header, so it is not told.
      return { again: "no answer", afterMs: null };
    }
    if (status === 401 || status === 403) {
      throw new ClassifiedStepError(
        { class: "needs_owner", kind: "credentials_rejected" },
        `Buda refused the API key (HTTP ${status} at ${endpoint}): it was deleted, it expired, or it may not read. Create a read-only key in Buda's settings and store it with npm run setup, step «Buda».`
      );
    }
    if (status === 429) return { again: "too many requests", afterMs: RATE_LIMIT_WAIT_MS };
    if (status >= 500) return { again: `HTTP ${status}`, afterMs: null };
    if (status !== 200) throw new BudaShapeError(endpoint, `HTTP ${status}`);
    try {
      return { body: JSON.parse(text) as unknown }; // json-ok: every reader below checks it against its schema, and a syntax error would quote the answer
    } catch {
      throw new BudaShapeError(endpoint, "not JSON");
    }
  }

  async function get<S extends z.ZodType>(endpoint: string, query: Record<string, string>, schema: S): Promise<z.output<S>> {
    const search = new URLSearchParams(query).toString();
    const path = `${API_PATH}/${endpoint}${search === "" ? "" : `?${search}`}`;
    for (let tried = 0; ; tried++) {
      const r = await attempt(endpoint, path);
      if ("body" in r) {
        const parsed = schema.safeParse(r.body);
        if (parsed.success) return parsed.data;
        const [issue] = parsed.error.issues;
        // zod's messages name what was expected and the type received, never the value.
        throw new BudaShapeError(endpoint, issue ? `${issue.path.join(".")}: ${issue.message}` : "refused");
      }
      const backoff = RETRY_AFTER_MS[tried];
      if (backoff === undefined) throw new ClassifiedStepError({ class: "transient", kind: "timeout" }, `Buda did not answer ${endpoint} after ${tried + 1} tries (${r.again})`);
      log(`Buda ${endpoint}: ${r.again}, trying again`);
      await deps.wait(r.afterMs ?? backoff);
    }
  }

  return {
    one: (endpoint, schema) => get(endpoint, {}, schema),
    async all(endpoint, name, item) {
      const page = z.object({ [name]: z.array(item), meta: metaSchema });
      for (let read = 0; read < LIST_READS; read++) {
        const items: z.output<typeof item>[] = [];
        const totals = new Set<number>();
        for (let n = 1, pages = 1; n <= pages; n++) {
          const answer = await get(endpoint, { page: String(n), per: String(PER_PAGE) }, page);
          const { meta } = answer as { meta: z.output<typeof metaSchema> };
          if (meta.current_page !== n) throw new BudaShapeError(endpoint, `page ${n} answers as page ${meta.current_page}`);
          items.push(...((answer as Record<string, unknown>)[name] as z.output<typeof item>[]));
          totals.add(meta.total_count);
          pages = meta.total_pages;
        }
        if (totals.size === 1 && totals.has(items.length) && new Set(items.map((i) => i.id)).size === items.length) return items;
      }
      throw new BudaShapeError(endpoint, `${LIST_READS} reads of its pages do not add up to the count they state`);
    },
  };
}

/** `text` without the key and the secret, whatever put them there. */
export function redactBuda(text: string, { key, secret }: BudaCredentials): string {
  return [key, secret].reduce((t, s) => t.replaceAll(s, "«redacted»"), text);
}
