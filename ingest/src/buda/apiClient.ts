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
import { BUDA_KEY_COMMAND } from "./keychainItems.js";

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

/** An item the documentation does not describe, in words that hold nothing of it but its id. `at`: its instant, where it states one. */
export type BudaOddItem = { what: string; at: string | null; why: string };
/** `unserved`: the status the list was refused with; Buda may answer so for a market or a currency the account never used. */
export type BudaList<T> = { items: T[]; odd: BudaOddItem[]; unserved: number | null };

export type BudaReader = {
  /** The object at `endpoint` («balances»). */
  one<S extends z.ZodType>(endpoint: string, schema: S): Promise<z.output<S>>;
  /** Every item of a paged list, which its answer holds under `name`; one that is not as documented is apart, and hides no other. */
  all<S extends z.ZodType>(endpoint: string, name: string, item: S): Promise<BudaList<z.output<S>>>;
};

/** A list Buda does not give this key, which it reads other things with. */
class UnservedError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

const idOf = (item: unknown): string | number | null => {
  const { id } = z.object({ id: z.union([z.string(), z.number()]) }).catch({ id: "" }).parse(item);
  return id === "" ? null : id;
};
const instantOf = (item: unknown): string | null => z.object({ created_at: z.iso.datetime().nullable() }).catch({ created_at: null }).parse(item).created_at;
// zod's messages name what was expected and the type received, never the value.
const issueOf = (error: z.ZodError): string => (error.issues[0] ? `${error.issues[0].path.join(".")}: ${error.issues[0].message}` : "refused");

export function budaReader(credentials: BudaCredentials, deps: BudaDeps = DEPS): BudaReader {
  let lastNonce = 0;
  let lastRequestAt: number | null = null;
  const nextNonce = (): string => {
    lastNonce = Math.max(deps.now() * 1000, lastNonce + 1);
    return String(lastNonce);
  };

  /** One try: the parsed JSON, or why to try again. */
  async function attempt(endpoint: string, path: string, isList: boolean): Promise<{ body: unknown } | { again: string; afterMs: number | null }> {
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
    if (isList && (status === 403 || status === 404)) throw new UnservedError(status);
    if (status === 401 || status === 403) {
      throw new ClassifiedStepError(
        { class: "needs_owner", kind: "api_key_rejected" },
        `Buda refused the API key (HTTP ${status} at ${endpoint}): it was deleted, it expired, or it may not read. Create a read-only key in Buda's settings and store it with ${BUDA_KEY_COMMAND}.`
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

  async function get<S extends z.ZodType>(endpoint: string, query: Record<string, string>, schema: S, isList = false): Promise<z.output<S>> {
    const search = new URLSearchParams(query).toString();
    const path = `${API_PATH}/${endpoint}${search === "" ? "" : `?${search}`}`;
    for (let tried = 0; ; tried++) {
      const r = await attempt(endpoint, path, isList);
      if ("body" in r) {
        const parsed = schema.safeParse(r.body);
        if (parsed.success) return parsed.data;
        throw new BudaShapeError(endpoint, issueOf(parsed.error));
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
      const page = z.object({ [name]: z.array(z.unknown()), meta: metaSchema });
      for (let read = 0; read < LIST_READS; read++) {
        const raw: unknown[] = [];
        const totals = new Set<number>();
        for (let n = 1, pages = 1; n <= pages; n++) {
          let answer: unknown;
          try {
            answer = await get(endpoint, { page: String(n), per: String(PER_PAGE) }, page, true);
          } catch (err) {
            if (err instanceof UnservedError && n === 1) return { items: [], odd: [], unserved: err.status };
            throw err instanceof UnservedError ? new BudaShapeError(endpoint, `page ${n}: ${err.message}`) : err;
          }
          const { meta } = answer as { meta: z.output<typeof metaSchema> };
          if (meta.current_page !== n) throw new BudaShapeError(endpoint, `page ${n} answers as page ${meta.current_page}`);
          raw.push(...((answer as Record<string, unknown>)[name] as unknown[]));
          totals.add(meta.total_count);
          pages = meta.total_pages;
        }
        const ids = raw.map(idOf).filter((id) => id !== null);
        if (totals.size !== 1 || !totals.has(raw.length) || new Set(ids).size !== ids.length) continue;
        const list: BudaList<z.output<typeof item>> = { items: [], odd: [], unserved: null };
        for (const one of raw) {
          const parsed = item.safeParse(one);
          if (parsed.success) list.items.push(parsed.data);
          else list.odd.push({ what: `Buda ${endpoint} ${idOf(one) ?? "(no id)"}`, at: instantOf(one), why: `not as documented (${issueOf(parsed.error)})` });
        }
        return list;
      }
      throw new BudaShapeError(endpoint, `${LIST_READS} reads of its pages do not add up to the count they state`);
    },
  };
}

/** `text` without the key and the secret, whatever put them there. */
export function redactBuda(text: string, { key, secret }: BudaCredentials): string {
  return [key, secret].reduce((t, s) => t.replaceAll(s, "«redacted»"), text);
}
