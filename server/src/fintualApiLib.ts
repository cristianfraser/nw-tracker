/**
 * What the Fintual poll asks of fintual.cl, and the files it keeps.
 *
 * - `/gql/`, the site's own GraphQL endpoint, with the web session (contracts `fintualSession.ts`).
 * - `GET /api/goals` (https://fintual.cl/api-docs/index.html) with `X-User-Email` and `X-User-Token`, only
 *   for an installation that still holds a token: `server/data/.fintual-api-session.json`,
 *   `{ email, token, updatedAt }`. Fintual gives out no new one (`fintualSignInCondition.ts`), so the
 *   file is never deleted here, and an answer that refuses the token falls to the web session.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FINTUAL_GQL_URL, fintualCookieHeader, fintualSession } from "nw-tracker-contracts/fintualSession";
import { fetchOut } from "./httpOut.js";
import { syncFilesDir } from "./syncFilesDir.js";
import { chileWallClockNow, type ChileWallClock } from "./chileDate.js";
import { fintualValuationAsOfYmd } from "./fintualSyncPolicy.js";
import { fintualAccountEmail, fintualCookieBesideToken, fintualSessionStore } from "./fintualCredentials.js";
import { fintualGoalById } from "./fintualGoals.js";
import { loadRootDotenv } from "./rootDotenv.js";

export { loadRootDotenv };

const FINTUAL_API_BASE = "https://fintual.cl/api";
const FINTUAL_MAX_RETRIES = 5;
const FINTUAL_BASE_BACKOFF_MS = 1500;

const FINTUAL_USER_AGENT = "nw-tracker-fintual-scripts/1.0";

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
async function fetchFintualWithBackoff(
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

/** This process's hold on the web session. */
const webSession = fintualSession({ store: fintualSessionStore(), fetch: (url, init) => fetchOut("fintual:session renewal", url, init) });

/**
 * POST a GraphQL query to `/gql/` with the web session. Returns `data`; throws when nobody is signed in
 * (`FintualSignInNeededError`), and on transport failure, non-2xx, or GraphQL `errors` so a future
 * auth/schema break surfaces (never a silent null that would let publish-date detection fall back
 * to "yesterday").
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
    "User-Agent": FINTUAL_USER_AGENT,
    Origin: "https://fintual.cl",
    Referer: "https://fintual.cl/f/",
  };
  const res = await webSession.send((cookie) =>
    fetchFintualWithBackoff(
      FINTUAL_GQL_URL,
      { method: "POST", headers: { ...headers, Cookie: cookie }, body: JSON.stringify({ operationName, query, variables }) },
      `POST /gql ${operationName}`
    )
  );
  const text = await res.text();
  let body: unknown;
  try {
    // json-ok: errors and data are checked below, and each caller's decoder checks its fields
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

type SavedToken = { email: string; token: string };

export type FintualGoalInvestment = { weight: number; asset_id: number };

export type FintualGoalRow = {
  id: string;
  name: string;
  navClp: number;
  /** `navClp` is the goal's own accrued balance (`fintualWebGoals.ts`), so it says nothing against that balance. */
  navFromWeb?: boolean;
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

function savedTokenPath(): string {
  return path.join(syncFilesDir(), ".fintual-api-session.json");
}

export function fintualGoalsSnapshotPath(): string {
  return path.join(syncFilesDir(), ".fintual-goals-latest.json");
}

export function fintualGoalMapPath(): string {
  return path.join(repoRootFromScriptsDir(), "server", "data", "fintual-goal-map.json");
}

function readSavedToken(): SavedToken | null {
  const p = savedTokenPath();
  if (!fs.existsSync(p)) return null;
  try {
    // json-ok: every field read is typeof-checked below
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    let email = typeof o.email === "string" ? o.email.trim() : "";
    let token = typeof o.token === "string" ? o.token.trim() : "";
    if (!email && typeof o.apiUserEmail === "string") email = o.apiUserEmail.trim();
    if (!token && typeof o.apiAccessToken === "string") token = o.apiAccessToken.trim();
    if (!email || !token) return null;
    return { email, token };
  } catch {
    return null;
  }
}

/** What `GET /api/goals` answers when it no longer takes the token, or is gone itself. Anything else is a failure to try again. */
const TOKEN_ENDED = new Set([401, 403, 404, 410]);

/** The goals by the saved API token; null when there is none for this account or Fintual no longer takes it. */
export async function fetchGoalsWithSavedToken(): Promise<FintualGoalRow[] | null> {
  loadRootDotenv();
  const saved = readSavedToken();
  if (saved === null || saved.email !== fintualAccountEmail()) return null;
  const cookie = fintualCookieBesideToken();
  const res = await fetchFintualWithBackoff(
    `${FINTUAL_API_BASE}/goals`,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": FINTUAL_USER_AGENT,
        "X-User-Email": saved.email,
        "X-User-Token": saved.token,
        ...(cookie === null ? {} : { Cookie: fintualCookieHeader(cookie) }),
      },
    },
    "GET /goals"
  );
  const text = await res.text();
  if (TOKEN_ENDED.has(res.status)) {
    console.warn(`sync: Fintual — the saved API token is not taken (HTTP ${res.status}); reading the goals with the web session.`);
    return null;
  }
  if (!res.ok) throw new Error(`Fintual GET /goals HTTP ${res.status}: ${text.slice(0, 300)}`);
  // json-ok: parseGoalsFromResponse checks every field it reads
  return parseGoalsFromResponse(JSON.parse(text) as unknown);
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
