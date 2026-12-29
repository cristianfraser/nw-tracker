/**
 * The goals of the last applied read as a file beside the sync's state (`.fintual-goals-latest.json`):
 * its `fetchedAt` is when Fintual was last asked (`readFintualLastCheckedAt`), the rest is for people.
 * And the installation's goal map, which names a goal's identity there.
 */
import fs from "node:fs";
import path from "node:path";
import { chileWallClockNow, type ChileWallClock } from "./chileDate.js";
import { fintualGoalById } from "./fintualGoals.js";
import { fintualValuationAsOfYmd } from "./fintualSyncPolicy.js";
import { repoRootFromSrc } from "./rootDotenv.js";
import { syncFilesDir } from "./syncFilesDir.js";

export type FintualGoalRow = {
  id: string;
  name: string;
  navClp: number;
  /** `navClp` comes from the goal's own accrued balance, so it says nothing against that balance. */
  navFromWeb?: boolean;
  /** Fintual's word for the kind of goal ("apv", "inbox", "investment"). */
  goalType?: string | null;
  /** An APV's regime ("a" / "b"). */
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

export function fintualGoalsSnapshotPath(): string {
  return path.join(syncFilesDir(), ".fintual-goals-latest.json");
}

function fintualGoalMapPath(): string {
  return path.join(repoRootFromSrc(), "server", "data", "fintual-goal-map.json");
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

function normalizeImportNotes(v: string): string {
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
