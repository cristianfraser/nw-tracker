/**
 * The person's Fintual goals by `GET /api/goals` (https://fintual.cl/api-docs/index.html), only for an
 * installation that still holds an API token from when Fintual gave them out: `{ email, token }` in
 * `.fintual-api-session.json`, beside the server's sync files. Fintual gives out no new one, so the file
 * is never deleted here, and an answer that refuses the token leaves the goals to the web session.
 */
import fs from "node:fs";
import path from "node:path";
import { fintualCookieHeader } from "nw-tracker-contracts/fintualSession";
import { log } from "../log.js";
import { resolveRepoRoot } from "../paths.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { fintualSessionStore } from "./gql.js";
import { knownFintualEmail } from "./signInEmail.js";
import type { ListedGoal } from "./webGoals.js";

export const API_GOALS = "api goals";
const FINTUAL_API_GOALS_URL = "https://fintual.cl/api/goals";
const TIMEOUT_MS = 60_000;
/** What it answers when it no longer takes the token, or is gone itself. Anything else is a failure to try again. */
const TOKEN_ENDED = new Set([401, 403, 404, 410]);

const tokenFile = (): string =>
  path.join(process.env.NW_TRACKER_SYNC_FILES_DIR?.trim() || path.join(resolveRepoRoot(), "server", "data"), ".fintual-api-session.json");

type SavedToken = { email: string; token: string };

function readSavedToken(): SavedToken | null {
  if (!fs.existsSync(tokenFile())) return null;
  let raw: unknown;
  try {
    // json-ok: every field read is typeof-checked below
    raw = JSON.parse(fs.readFileSync(tokenFile(), "utf8")) as unknown;
  } catch {
    return null;
  }
  const o = (raw ?? {}) as Record<string, unknown>;
  // The second name of each is an older file's.
  const text = (...names: string[]): string => names.map((n) => o[n]).find((v): v is string => typeof v === "string" && v.trim() !== "")?.trim() ?? "";
  const email = text("email", "apiUserEmail");
  const token = text("token", "apiAccessToken");
  return email && token ? { email, token } : null;
}

/** The session sent beside the token; one that cannot be read is said and left out, since the token needs none. */
function cookieBesideToken(): string | null {
  try {
    return fintualSessionStore().read();
  } catch (err) {
    log(`going on without a session cookie: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** The answer to `GET /api/goals`, or null when there is no token for this account or Fintual no longer takes it. `knownEmail` is a parameter for the tests. */
export async function fetchGoalsWithSavedToken(knownEmail: () => string | null = knownFintualEmail): Promise<unknown> {
  loadRootDotenv();
  const saved = readSavedToken();
  if (saved === null || saved.email !== (process.env.FINTUAL_EMAIL?.trim() || knownEmail())) return null;
  const cookie = cookieBesideToken();
  const res = await fetch(FINTUAL_API_GOALS_URL, {
    headers: {
      Accept: "application/json",
      "X-User-Email": saved.email,
      "X-User-Token": saved.token,
      ...(cookie === null ? {} : { Cookie: fintualCookieHeader(cookie) }),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (TOKEN_ENDED.has(res.status)) {
    log(`the saved API token is not taken (HTTP ${res.status}): reading the goals with the web session`);
    return null;
  }
  if (!res.ok) throw new Error(`Fintual GET /goals HTTP ${res.status}: ${text.slice(0, 300)}`);
  // json-ok: decodeFintualApiGoals checks every field it reads
  return JSON.parse(text) as unknown;
}

/** The goals of one answer; an entry with no id or no value is left out, as it always was. */
export function decodeFintualApiGoals(json: unknown): ListedGoal[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((item: unknown): ListedGoal[] => {
    const { id, attributes } = (item ?? {}) as { id?: unknown; attributes?: unknown };
    if (id == null || String(id) === "" || !attributes || typeof attributes !== "object") return [];
    const { name, nav, goal_type, regime } = attributes as { name?: unknown; nav?: unknown; goal_type?: unknown; regime?: unknown };
    const value = typeof nav === "number" || typeof nav === "string" ? Number(nav) : NaN;
    if (!Number.isFinite(value)) return [];
    return [
      {
        goal_id: String(id),
        name: typeof name === "string" ? name : "",
        goal_type: typeof goal_type === "string" ? goal_type : null,
        regime: typeof regime === "string" ? regime : null,
        listed_value: value,
        listed_by_itself: true,
      },
    ];
  });
}
