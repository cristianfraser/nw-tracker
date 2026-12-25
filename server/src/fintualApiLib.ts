/**
 * Fintual public API (https://fintual.cl/api-docs/index.html, basePath `/api`).
 *
 * Flow (Swagger):
 * 1. `POST /api/access_tokens` with `{ "user": { "email", "password" } }`
 * 2. `GET /api/goals` with `X-User-Email`, `X-User-Token` (token from `data.attributes.token`), and
 *    optionally **`Cookie`** — the browser sends `_fintual_session_cookie`; copy that value into
 *    repo-root `.env` as **`FINTUAL_COOKIE`** so server-side `fetch` matches the browser request.
 *
 * Token path in the login JSON: `data.attributes.token`.
 *
 * Credentials: `fintualCredentials.ts` — the repo-root `.env` (`FINTUAL_EMAIL`, `FINTUAL_PASSWORD`,
 * optional `FINTUAL_COOKIE`), else the Keychain items `npm run setup` and its Fintual sign-in keep.
 * Persisted session: `server/data/.fintual-api-session.json` — `{ email, token, updatedAt }`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchOut } from "./httpOut.js";
import { syncFilesDir } from "./syncFilesDir.js";
import { chileWallClockNow, type ChileWallClock } from "./chileDate.js";
import { fintualValuationAsOfYmd } from "./fintualSyncPolicy.js";
import { assertFintualLoginNotBlocked, blockFintualLogin, clearFintualLoginBlock, FintualLoginRefusedError } from "./fintualLoginBlock.js";
import { fintualCredentialChangedAt, fintualLoginCredentials, fintualSessionCookieValue } from "./fintualCredentials.js";
import { fintualGoalById } from "./fintualGoals.js";
import { loadRootDotenv } from "./rootDotenv.js";

export { loadRootDotenv };

export const FINTUAL_API_BASE = "https://fintual.cl/api";
const FINTUAL_MAX_RETRIES = 5;
const FINTUAL_BASE_BACKOFF_MS = 1500;

const FINTUAL_FETCH_HEADERS = {
  Accept: "application/json",
  "Content-Type": "application/json",
  "User-Agent": "nw-tracker-fintual-scripts/1.0",
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMsFromResponse(res: Response, body: unknown): number | null {
  const h = res.headers.get("retry-after");
  if (h) {
    const s = Number(h);
    if (Number.isFinite(s) && s > 0) return Math.round(s * 1000);
  }
  if (body && typeof body === "object") {
    const v = (body as { retry_after?: unknown }).retry_after;
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.round(v * 1000);
    if (typeof v === "string") {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return Math.round(n * 1000);
    }
  }
  return null;
}

function shouldRetryStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

/**
 * Fintual HTTP helper with retry/backoff for transient failures (429/5xx/network).
 */
export async function fetchFintualWithBackoff(
  url: string,
  init: RequestInit,
  label: string
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= FINTUAL_MAX_RETRIES; attempt++) {
    try {
      const res = await fetchOut(`fintual:${label}`, url, init);
      if (!shouldRetryStatus(res.status) || attempt === FINTUAL_MAX_RETRIES) return res;
      let body: unknown = null;
      try {
        body = (await res.clone().json()) as unknown;
      } catch {
        body = null;
      }
      const hinted = retryAfterMsFromResponse(res, body);
      const backoff = hinted ?? Math.round(FINTUAL_BASE_BACKOFF_MS * 2 ** attempt);
      const waitMs = Math.min(backoff, 120_000);
      console.warn(
        `Fintual ${label}: HTTP ${res.status} (attempt ${attempt + 1}/${FINTUAL_MAX_RETRIES + 1}), retry in ${Math.round(waitMs / 1000)}s`
      );
      await sleep(waitMs);
      continue;
    } catch (err) {
      lastErr = err;
      if (attempt === FINTUAL_MAX_RETRIES) break;
      const waitMs = Math.min(Math.round(FINTUAL_BASE_BACKOFF_MS * 2 ** attempt), 120_000);
      console.warn(
        `Fintual ${label}: network error (attempt ${attempt + 1}/${FINTUAL_MAX_RETRIES + 1}), retry in ${Math.round(waitMs / 1000)}s`
      );
      await sleep(waitMs);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Fintual ${label}: request failed after retries`);
}

/**
 * The site's own GraphQL endpoint (Apollo), authenticated by the `_fintual_session_cookie`
 * session cookie only — the same cookie `GET /api/goals` uses. This replaced the classic
 * `/api/real_assets/:id(/days)` endpoints, which as of 2026-09-14 answer 401
 * "Bearer token seems to be missing" to X-User-Token / cookie / classic access-token auth
 * (they moved behind a Bearer-JWT gateway with no drop-in token). The `/gql/` balance queries
 * carry the correct fund publish DATE, which real_assets was our only source of.
 */
export const FINTUAL_GQL_URL = "https://fintual.cl/gql/";

/**
 * POST a GraphQL query to `/gql/` with the session cookie. Returns `data`; throws on transport
 * failure, non-2xx, or GraphQL `errors` so a future auth/schema break surfaces (never a silent
 * null that would let publish-date detection fall back to "yesterday").
 */
export async function fetchFintualGqlDocument(
  query: string,
  variables: Record<string, unknown>,
  operationName: string
): Promise<Record<string, unknown>> {
  loadRootDotenv();
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": FINTUAL_FETCH_HEADERS["User-Agent"],
    Origin: "https://fintual.cl",
    Referer: "https://fintual.cl/f/",
  };
  const cookie = fintualSessionCookieValue();
  if (cookie) headers.Cookie = normalizeFintualCookieInput(cookie);
  const res = await fetchFintualWithBackoff(
    FINTUAL_GQL_URL,
    { method: "POST", headers, body: JSON.stringify({ operationName, query, variables }) },
    `POST /gql ${operationName}`
  );
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Fintual /gql ${operationName}: non-JSON HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`Fintual /gql ${operationName}: HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  const errors = (body as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    throw new Error(`Fintual /gql ${operationName}: ${JSON.stringify(errors).slice(0, 300)}`);
  }
  const data = (body as { data?: unknown }).data;
  if (!data || typeof data !== "object") {
    throw new Error(`Fintual /gql ${operationName}: missing data in response`);
  }
  return data as Record<string, unknown>;
}

export type FintualSession = {
  email: string;
  token: string;
  updatedAt: string;
};

export type FintualGoalInvestment = { weight: number; asset_id: number };

export type FintualGoalRow = {
  id: string;
  name: string;
  navClp: number;
  investments?: FintualGoalInvestment[];
  /** `attributes.goal_type` (e.g. "apv", "inbox", "investment") — dispatches the /gql balance query. */
  goalType?: string | null;
  /** `attributes.regime` (e.g. "a" / "b" for APV) — dispatches the /gql balance query. */
  regime?: string | null;
};

export type FintualGoalSnapshot = {
  fetchedAt: string;
  asOfDate: string;
  goals: {
    id: string;
    name: string;
    navClp: number;
    matchedNotes: string | null;
  }[];
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function repoRootFromScriptsDir(): string {
  return path.resolve(__dirname, "../..");
}

export function fintualSessionPath(): string {
  return path.join(syncFilesDir(), ".fintual-api-session.json");
}

export function fintualGoalsSnapshotPath(): string {
  return path.join(syncFilesDir(), ".fintual-goals-latest.json");
}

export function fintualGoalMapPath(): string {
  return path.join(repoRootFromScriptsDir(), "server", "data", "fintual-goal-map.json");
}

export function requireFintualPasswordEnv(): { email: string; password: string } {
  loadRootDotenv();
  return fintualLoginCredentials();
}

/** Token from `POST /api/access_tokens` — Swagger / JSON:API shape. */
export function extractAccessTokenFromLoginJson(body: unknown): string {
  if (!body || typeof body !== "object") throw new Error("Login response is not a JSON object");
  const data = (body as { data?: { attributes?: { token?: unknown } } }).data;
  const token = data?.attributes?.token;
  if (typeof token !== "string" || !token.trim()) {
    throw new Error(
      `Missing data.attributes.token in login JSON: ${JSON.stringify(body).slice(0, 2000)}`
    );
  }
  return token.trim();
}

/** Words of an answer about the e-mail or password it was sent (no list of Fintual's is known). */
const SPEAKS_OF_CREDENTIALS = /password|contrase|credential|credencial|e-?mail|correo|log ?in|sign ?in|locked|bloquead/i;

/**
 * Whether an answer to the sign-in refuses the e-mail or password. UNVERIFIED: no refusal of this
 * endpoint is on record. The block it starts ends only by hand, so an answer that may be about
 * something else is none: a 401 is a refusal unless it asks for a bearer token (what Fintual's
 * gateway answered when it took over `/api/real_assets`); a 400, 403, 422 or 423, which a changed
 * request shape or a firewall also gives, only with a JSON body that speaks of the credentials.
 * After any other failure the next sync tries again.
 */
export function isFintualLoginRefusal(status: number, body: unknown): boolean {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (status === 401) return !/bearer/i.test(text);
  return [400, 403, 422, 423].includes(status) && typeof body === "object" && SPEAKS_OF_CREDENTIALS.test(text);
}

/** POST /api/access_tokens. A refused e-mail or password blocks the next ones (`fintualLoginBlock.ts`). */
export async function loginFintualApi(email: string, password: string): Promise<{ token: string }> {
  const url = `${FINTUAL_API_BASE}/access_tokens`;
  const res = await fetchFintualWithBackoff(
    url,
    {
    method: "POST",
    headers: { ...FINTUAL_FETCH_HEADERS },
    body: JSON.stringify({ user: { email, password } }),
    },
    "POST /access_tokens"
  );
  const text = await res.text();
  let body: unknown;
  try {
    // json-ok: extractAccessTokenFromLoginJson reads data.attributes.token and throws when it is missing; not JSON stays text and is refused there
    body = JSON.parse(text) as unknown;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const detail = typeof body === "string" ? body : JSON.stringify(body);
    const message = `Fintual login HTTP ${res.status}: ${detail}`;
    if (!isFintualLoginRefusal(res.status, body)) throw new Error(message);
    blockFintualLogin(`HTTP ${res.status}`);
    throw new FintualLoginRefusedError(message);
  }
  const token = extractAccessTokenFromLoginJson(body);
  clearFintualLoginBlock();
  return { token };
}

function readFintualSession(): FintualSession | null {
  const p = fintualSessionPath();
  if (!fs.existsSync(p)) return null;
  try {
    // json-ok: every field read is typeof-checked below
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    const updatedAt = typeof o.updatedAt === "string" ? o.updatedAt : "";
    let email = typeof o.email === "string" ? o.email.trim() : "";
    let token = typeof o.token === "string" ? o.token.trim() : "";
    if (!email && typeof o.apiUserEmail === "string") email = o.apiUserEmail.trim();
    if (!token && typeof o.apiAccessToken === "string") token = o.apiAccessToken.trim();
    if (!email || !token) return null;
    return { email, token, updatedAt: updatedAt || new Date(0).toISOString() };
  } catch {
    return null;
  }
}

function writeFintualSession(session: FintualSession): void {
  const p = fintualSessionPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    JSON.stringify(
      { email: session.email, token: session.token, updatedAt: session.updatedAt },
      null,
      2
    ),
    "utf8"
  );
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    /* ignore on windows */
  }
}

/**
 * Build `Cookie` header value for `_fintual_session_cookie`.
 * Accepts the raw cookie value, `name=value`, or several `;`-separated pairs (as in DevTools).
 */
export function normalizeFintualCookieInput(raw: string): string {
  const t = raw.trim().replace(/^["']|["']$/g, "");
  if (!t) return t;
  if (t.includes(";")) return t;
  if (t.includes("=")) return t;
  return `_fintual_session_cookie=${t}`;
}

/** GET /api/goals — Swagger: `X-User-Email`, `X-User-Token`; optional `Cookie`, the Fintual session (`fintualCredentials.ts`). */
function goalsFetchHeaders(email: string, token: string): Record<string, string> {
  loadRootDotenv();
  const h: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": FINTUAL_FETCH_HEADERS["User-Agent"],
    "X-User-Email": email,
    "X-User-Token": token,
  };
  const cookie = fintualSessionCookieValue();
  if (cookie) {
    h.Cookie = normalizeFintualCookieInput(cookie);
  }
  return h;
}

async function fetchGoalsResponse(email: string, token: string): Promise<Response> {
  return fetchFintualWithBackoff(
    `${FINTUAL_API_BASE}/goals`,
    {
      headers: goalsFetchHeaders(email, token),
    },
    "GET /goals"
  );
}

export async function fintualGoalsAuthorized(email: string, token: string): Promise<boolean> {
  try {
    const res = await fetchGoalsResponse(email, token);
    await res.text();
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Returns email + access token, reusing `server/data/.fintual-api-session.json` when still valid,
 * otherwise `POST /access_tokens` (never while a refusal blocks it) and persists after a successful
 * `GET /api/goals` probe.
 */
export async function getValidFintualSession(): Promise<{ email: string; token: string }> {
  const { email, password } = requireFintualPasswordEnv();
  const saved = readFintualSession();
  if (saved && saved.email === email && (await fintualGoalsAuthorized(saved.email, saved.token))) {
    return { email: saved.email, token: saved.token };
  }
  assertFintualLoginNotBlocked(() => fintualCredentialChangedAt(email));
  const { token } = await loginFintualApi(email, password);
  const probe = await fetchGoalsResponse(email, token);
  const probeText = await probe.text();
  if (!probe.ok) {
    throw new Error(
      `GET /api/goals returned HTTP ${probe.status} after successful login.\n` +
        `Headers: X-User-Email, X-User-Token (from POST /access_tokens → data.attributes.token)` +
        `${fintualSessionCookieValue() ? ", Cookie (the Fintual session)" : ""}.\n` +
        `If you see 401, sign in again with \`npm run fetch:fintual-session -w nw-tracker-ingest\` ` +
        `(a FINTUAL_COOKIE line in \`.env\` is read first: delete it or replace its value), then retry.\n` +
        `Response (truncated): ${probeText.slice(0, 800)}`
    );
  }
  const session: FintualSession = {
    email,
    token,
    updatedAt: new Date().toISOString(),
  };
  writeFintualSession(session);
  return { email, token };
}

/** GET /api/goals — same auth as Swagger. */
export async function fetchFintualGoalsRaw(email: string, token: string): Promise<unknown> {
  const res = await fetchGoalsResponse(email, token);
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const detail = typeof body === "string" ? body : JSON.stringify(body);
    throw new Error(`Fintual GET /goals HTTP ${res.status}: ${detail}`);
  }
  return body;
}

/**
 * The goal map (`server/data/fintual-goal-map.json`, `byGoalId`: goal id → identity string). No
 * file: no overrides. A file that does not parse, or is not that shape, throws.
 */
export function loadGoalIdOverrides(): Record<string, string> {
  const p = fintualGoalMapPath();
  if (!fs.existsSync(p)) return {};
  // json-ok: loadGoalIdOverrides checks the object and every byGoalId value below, else it throws
  const j = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
  if (!j || typeof j !== "object") throw new Error(`fintual goal map is not a JSON object: ${p}`);
  const by = (j as { byGoalId?: unknown }).byGoalId;
  if (!by || typeof by !== "object") throw new Error(`fintual goal map missing byGoalId object: ${p}`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(by as Record<string, unknown>)) {
    if (typeof v !== "string" || !v.trim()) {
      throw new Error(`fintual goal map byGoalId["${k}"] must be a non-empty string: ${p}`);
    }
    out[String(k)] = normalizeImportNotes(v.trim());
  }
  return out;
}

export function normalizeImportNotes(v: string): string {
  const t = v.trim();
  if (t.startsWith("import:excel|key=")) return t;
  if (/^[\w_]+$/.test(t)) return `import:excel|key=${t}`;
  return t;
}

/**
 * The identity string a snapshot records for a goal (`matchedNotes`, provenance only): the goal
 * map's entry, else the certificado key of a goal the app tracks (`fintual_goals`); null for any
 * other goal. The account a goal is valued on is resolved from the certificado key alone
 * (`resolveFintualGoalApplyAccount`), never from this string.
 */
export function matchGoalToImportNotes(
  goalId: string,
  _name: string,
  byGoalId: Record<string, string>
): string | null {
  return byGoalId[goalId] ?? fintualGoalById(goalId)?.importKey ?? null;
}

export function parseGoalsFromResponse(json: unknown): FintualGoalRow[] {
  if (!json || typeof json !== "object") return [];
  const data = (json as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const out: FintualGoalRow[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const g = item as { id?: unknown; attributes?: unknown };
    const id = g.id != null ? String(g.id) : "";
    const attrs = g.attributes;
    if (!attrs || typeof attrs !== "object") continue;
    const a = attrs as {
      name?: unknown;
      nav?: unknown;
      investments?: unknown;
      goal_type?: unknown;
      regime?: unknown;
    };
    const name = typeof a.name === "string" ? a.name : "";
    const goalType = typeof a.goal_type === "string" ? a.goal_type : null;
    const regime = typeof a.regime === "string" ? a.regime : null;
    const investments: FintualGoalInvestment[] = [];
    if (Array.isArray(a.investments)) {
      for (const raw of a.investments) {
        if (!raw || typeof raw !== "object") continue;
        const o = raw as { weight?: unknown; asset_id?: unknown };
        const weight = typeof o.weight === "number" ? o.weight : Number(o.weight);
        const asset_id = typeof o.asset_id === "number" ? o.asset_id : Number(o.asset_id);
        if (Number.isFinite(weight) && Number.isFinite(asset_id)) {
          investments.push({ weight, asset_id });
        }
      }
    }
    const navRaw = a.nav;
    const nav =
      typeof navRaw === "number"
        ? navRaw
        : typeof navRaw === "string"
          ? Number(navRaw)
          : NaN;
    if (!id || !Number.isFinite(nav)) continue;
    out.push({
      id,
      name,
      navClp: nav,
      investments: investments.length ? investments : undefined,
      goalType,
      regime,
    });
  }
  return out;
}

export function buildGoalsSnapshot(
  goals: FintualGoalRow[],
  byGoalId: Record<string, string>,
  cl: ChileWallClock = chileWallClockNow(),
  asOfDateOverride?: string
): FintualGoalSnapshot {
  const asOfDate = asOfDateOverride ?? fintualValuationAsOfYmd(cl);
  return {
    fetchedAt: new Date().toISOString(),
    asOfDate,
    goals: goals.map((g) => ({
      id: g.id,
      name: g.name,
      navClp: g.navClp,
      matchedNotes: matchGoalToImportNotes(g.id, g.name, byGoalId),
    })),
  };
}

export function writeGoalsSnapshot(snap: FintualGoalSnapshot): void {
  const p = fintualGoalsSnapshotPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(snap, null, 2), "utf8");
}
