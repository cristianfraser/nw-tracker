import { deploymentProfile, liveEnvText } from "./config.js";
import { fetchOut } from "./httpOut.js";

/**
 * Phone push for a short list of critical notifications (docs/push-alerts-plan.md P3), through
 * ntfy: `insertAppMessage` calls {@link pushNotificationForCondition} after writing a keyed
 * notification. ntfy.sh is a public relay, so a push carries the notification's TITLE ONLY — no
 * body, no click URL (it would hand the home server's name to the relay) — published as JSON to the
 * server's root so any title needs no header encoding. Off unless `NTFY_TOPIC` is set (read live);
 * never on the demo or under Vitest. Fire-and-forget and never throws: a failed push is one stderr
 * line, never a condition of its own (the push channel failing must not push).
 */

/**
 * The condition keys that push: an entry ending in `:` is a prefix (a family), any other entry is
 * one key, matched exactly (`db-backup` does not match `db-backup-secondary`). `raiseConditionOnce`
 * inserts once per open condition, so a key pushes once per episode. Not `error:` (noisy).
 */
export const PUSH_CONDITION_ALLOWLIST: readonly string[] = [
  "db-backup",
  "db-backup-secondary",
  "ingest:nightly",
  "bank-login:",
  "job-overdue:",
  "cache-warm",
  "foreign-keys",
  "condition-triage",
];

export function conditionKeyPushes(conditionKey: string): boolean {
  return PUSH_CONDITION_ALLOWLIST.some((entry) => (entry.endsWith(":") ? conditionKey.startsWith(entry) : conditionKey === entry));
}

/** At most this many pushes per {@link PUSH_STORM_WINDOW_MS}; past it one overflow push, then silence. */
export const PUSH_STORM_LIMIT = 5;
export const PUSH_STORM_WINDOW_MS = 10 * 60_000;
export const PUSH_OVERFLOW_TITLE = "More notifications on the Activity page";
const PUSH_TIMEOUT_MS = 10_000;
const DEFAULT_NTFY_SERVER = "https://ntfy.sh";
/** ntfy's own topic rule; anything else would be refused (or land in a JSON field unescaped). */
const NTFY_TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type PushChannel = { server: string; topic: string };

/**
 * Where pushes go, or null when they are off: no `NTFY_TOPIC`, an invalid one, the demo, or Vitest.
 * `env` and `demo` are parameters so the rule itself can be tested.
 */
export function pushChannel(env: NodeJS.ProcessEnv = process.env, demo: boolean = deploymentProfile().demo): PushChannel | null {
  if (env.VITEST || demo) return null;
  const topic = liveEnvText("NTFY_TOPIC", env);
  if (topic == null) return null;
  if (!NTFY_TOPIC_RE.test(topic)) {
    console.error("[push] NTFY_TOPIC is not a valid ntfy topic: no push");
    return null;
  }
  const server = (liveEnvText("NTFY_SERVER", env) ?? DEFAULT_NTFY_SERVER).replace(/\/+$/, "");
  return { server, topic };
}

/** The fixed storm window, in memory: starts at its first push, counts, and lets one overflow through. */
type StormWindow = { startMs: number; sent: number; overflowSent: boolean };
let storm: StormWindow | null = null;

/** Forgets the storm window (tests: the shared Vitest project keeps module state across files). */
export function resetPushStormWindow(): void {
  storm = null;
}

/**
 * What a push of `title` becomes under the storm cap at `nowMs`: the title itself, the overflow
 * title (the first push past the limit in a window), or null (silence until the window ends).
 * Counts it.
 */
export function admitPush(title: string, nowMs: number): string | null {
  if (storm == null || nowMs - storm.startMs >= PUSH_STORM_WINDOW_MS) storm = { startMs: nowMs, sent: 0, overflowSent: false };
  if (storm.sent < PUSH_STORM_LIMIT) {
    storm.sent += 1;
    return title;
  }
  if (!storm.overflowSent) {
    storm.overflowSent = true;
    return PUSH_OVERFLOW_TITLE;
  }
  return null;
}

/** Publishes one title-only push; resolves either way (a failure is a stderr line naming neither topic nor URL). */
export async function publishPush(channel: PushChannel, title: string): Promise<void> {
  try {
    const res = await fetchOut(
      "ntfy",
      `${channel.server}/`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ topic: channel.topic, title: title.slice(0, 200), priority: 4 }),
      },
      { timeoutMs: PUSH_TIMEOUT_MS }
    );
    if (!res.ok) console.error(`[push] ntfy answered HTTP ${res.status}: push not sent`);
  } catch (e) {
    console.error(`[push] push not sent: ${e instanceof Error ? e.name : "error"}`);
  }
}

/**
 * The hook of `insertAppMessage`: pushes `title` when `conditionKey` is on the allowlist, the
 * channel is on and the storm cap admits it. Never throws, never waits. Returns the promise of the
 * push it started (tests), or null.
 */
export function pushNotificationForCondition(
  title: string,
  conditionKey: string,
  opts: { channel?: PushChannel | null; nowMs?: number } = {}
): Promise<void> | null {
  try {
    if (!conditionKeyPushes(conditionKey)) return null;
    const channel = opts.channel === undefined ? pushChannel() : opts.channel;
    if (channel == null) return null;
    const admitted = admitPush(title, opts.nowMs ?? Date.now());
    if (admitted == null) return null;
    return publishPush(channel, admitted);
  } catch (e) {
    console.error(`[push] push skipped: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
