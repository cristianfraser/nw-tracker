/**
 * Rate-limit and backoff for Banco Central BDE / legacy SBIF HTTP (shared gate).
 * State persists across dev server reloads so stale sync does not hammer external APIs.
 */
import fs from "node:fs";
import path from "node:path";
import { insertAppMessage } from "./appMessages.js";
import { serverConfig } from "./config.js";
import { syncFilesDir } from "./syncFilesDir.js";

type SbifApiGateFile = {
  /** Do not call SBIF before this epoch ms. */
  backoff_until_ms?: number;
  last_request_at_ms?: number;
  consecutive_failures?: number;
};

function gatePath(): string {
  const primary = path.join(syncFilesDir(), ".bcentral-api-gate.json");
  const legacy = path.join(syncFilesDir(), ".sbif-api-gate.json");
  if (fs.existsSync(primary)) return primary;
  if (fs.existsSync(legacy)) return legacy;
  return primary;
}

function loadGate(): SbifApiGateFile {
  const p = gatePath();
  // No gate file: no call was made yet, so no spacing and no backoff apply. A file that cannot be
  // read (permissions, I/O) throws — an unreadable gate is not an open one.
  if (!fs.existsSync(p)) return {};
  const text = fs.readFileSync(p, "utf8");
  let raw: unknown;
  let parseError: unknown = null;
  try {
    // json-ok: this module wrote the file (saveGate); a non-object file is moved aside
    raw = JSON.parse(text) as unknown;
  } catch (e) {
    parseError = e;
  }
  if (parseError != null || !raw || typeof raw !== "object" || Array.isArray(raw)) {
    // Corrupt gate file: the backoff it held is lost. Keep it aside and say so; the gate starts
    // open (a blocked API answers the next call and re-arms it). A failed rename throws.
    const aside = `${p}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.renameSync(p, aside);
    console.error(
      `[bcentral-gate] corrupt gate file ${p} — moved aside to ${aside}; starting with no backoff`,
      parseError ?? "not a JSON object"
    );
    insertAppMessage(
      "notification",
      "Banco Central gate file was corrupt",
      `The Banco Central API gate file could not be read and was moved aside as ${path.basename(aside)}. ` +
        `The backoff it held is lost: the gate starts open.`
    );
    return {};
  }
  return raw as SbifApiGateFile;
}

function saveGate(g: SbifApiGateFile): void {
  const p = gatePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(g, null, 2) + "\n", "utf8");
}

const MIN_INTERVAL_MS = () => serverConfig().bcentralGate.minIntervalMs;
const BACKOFF_BASE_MS = () => serverConfig().bcentralGate.backoffBaseMs;
const BACKOFF_MAX_MS = () => serverConfig().bcentralGate.backoffMaxMs;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when BDE/SBIF calls should be skipped (quota / block backoff). */
export function isSbifApiInBackoff(nowMs = Date.now()): boolean {
  const g = loadGate();
  const until = g.backoff_until_ms ?? 0;
  return until > nowMs;
}

export function sbifApiBackoffRemainingMs(nowMs = Date.now()): number {
  const g = loadGate();
  const until = g.backoff_until_ms ?? 0;
  return Math.max(0, until - nowMs);
}

/** Wait for min spacing between SBIF HTTP calls. */
export async function acquireSbifRequestSlot(nowMs = Date.now()): Promise<void> {
  const g = loadGate();
  const until = g.backoff_until_ms ?? 0;
  if (until > nowMs) {
    throw new Error(
      `BCentral API backoff active until ${new Date(until).toISOString()} (${Math.ceil((until - nowMs) / 1000)}s remaining)`
    );
  }
  const last = g.last_request_at_ms ?? 0;
  const wait = MIN_INTERVAL_MS() - (nowMs - last);
  if (wait > 0) await sleep(wait);
}

export function isSbifQuotaOrBlockError(e: unknown): boolean {
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return (
    msg.includes("web page blocked") ||
    msg.includes("quota") ||
    msg.includes("cuota") ||
    msg.includes("429") ||
    msg.includes("403 forbidden") ||
    (msg.includes("sbif http 5") && !msg.includes("no hay datos")) ||
    (msg.includes("bcentral http 5") && !msg.includes("no hay datos"))
  );
}

export function recordSbifRequestSuccess(nowMs = Date.now()): void {
  const g = loadGate();
  g.last_request_at_ms = nowMs;
  g.consecutive_failures = 0;
  saveGate(g);
}

export function recordSbifRequestFailure(e: unknown, nowMs = Date.now()): void {
  const g = loadGate();
  g.last_request_at_ms = nowMs;
  if (!isSbifQuotaOrBlockError(e)) {
    saveGate(g);
    return;
  }
  const fails = (g.consecutive_failures ?? 0) + 1;
  const mult = Math.min(8, fails);
  const backoff = Math.min(BACKOFF_MAX_MS(), BACKOFF_BASE_MS() * mult);
  g.consecutive_failures = fails;
  g.backoff_until_ms = nowMs + backoff;
  saveGate(g);
}
