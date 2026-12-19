import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PUSH_OVERFLOW_TITLE,
  PUSH_STORM_LIMIT,
  PUSH_STORM_WINDOW_MS,
  conditionKeyPushes,
  pushChannel,
  pushNotificationForCondition,
  resetPushStormWindow,
} from "./pushNotify.js";

const CHANNEL = { server: "http://127.0.0.1:9", topic: "push_test_topic" };

afterEach(() => {
  resetPushStormWindow();
});

function stubFetch(impl: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: init.headers as Record<string, string> }); // json-ok: the test's own stub reading what it was sent
      return impl(url, init);
    })
  );
  return calls;
}

describe("conditionKeyPushes", () => {
  it("matches a plain entry exactly and a `:` entry as a prefix", () => {
    expect(conditionKeyPushes("db-backup")).toBe(true);
    expect(conditionKeyPushes("db-backup-secondary")).toBe(true);
    expect(conditionKeyPushes("ingest:nightly")).toBe(true);
    expect(conditionKeyPushes("bank-login:santander")).toBe(true);
    expect(conditionKeyPushes("job-overdue:ingest.nightly")).toBe(true);
    expect(conditionKeyPushes("cache-warm")).toBe(true);
    expect(conditionKeyPushes("foreign-keys")).toBe(true);
    expect(conditionKeyPushes("condition-triage")).toBe(true);
  });

  it("leaves out everything else, look-alikes included", () => {
    expect(conditionKeyPushes("ingest-unit:nightly:santander")).toBe(false);
    expect(conditionKeyPushes("ingest:hourly")).toBe(false);
    expect(conditionKeyPushes("ingest:nightly:extra")).toBe(false);
    expect(conditionKeyPushes("error:0123456789abcdef")).toBe(false);
    expect(conditionKeyPushes("bank-login")).toBe(false);
    expect(conditionKeyPushes("job-waiting:ingest.hourly")).toBe(false);
    expect(conditionKeyPushes("db-backup-tertiary")).toBe(false);
    expect(conditionKeyPushes("scheduler-run:condition-triage-pick")).toBe(false);
  });
});

describe("pushChannel", () => {
  it("is off without NTFY_TOPIC, on the demo, under Vitest, and for a topic ntfy would refuse", () => {
    expect(pushChannel({}, false)).toBeNull();
    expect(pushChannel({ NTFY_TOPIC: "  " }, false)).toBeNull();
    expect(pushChannel({ NTFY_TOPIC: "abc" }, true)).toBeNull();
    expect(pushChannel({ NTFY_TOPIC: "abc", VITEST: "true" }, false)).toBeNull();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(pushChannel({ NTFY_TOPIC: "has/slash" }, false)).toBeNull();
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("is on with a topic, at ntfy.sh unless NTFY_SERVER says otherwise", () => {
    expect(pushChannel({ NTFY_TOPIC: "abc_DEF-123" }, false)).toEqual({ server: "https://ntfy.sh", topic: "abc_DEF-123" });
    expect(pushChannel({ NTFY_TOPIC: "abc", NTFY_SERVER: "http://127.0.0.1:8080/" }, false)).toEqual({
      server: "http://127.0.0.1:8080",
      topic: "abc",
    });
  });

  it("is off in this process (Vitest), whatever the environment", () => {
    expect(pushChannel()).toBeNull();
  });
});

describe("pushNotificationForCondition", () => {
  it("publishes the title only, as JSON to the server's root", async () => {
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    await pushNotificationForCondition("Bank login latched: «santander»\nsecond line", "bank-login:santander", { channel: CHANNEL, nowMs: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:9/");
    expect(calls[0]?.body).toEqual({ topic: "push_test_topic", title: "Bank login latched: «santander»\nsecond line", priority: 4 });
    expect(Object.keys(calls[0]?.headers ?? {})).toEqual(["content-type"]);
  });

  it("does nothing for a key off the allowlist or without a channel", () => {
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    expect(pushNotificationForCondition("x", "error:0123456789abcdef", { channel: CHANNEL, nowMs: 0 })).toBeNull();
    expect(pushNotificationForCondition("x", "db-backup", { channel: null, nowMs: 0 })).toBeNull();
    expect(pushNotificationForCondition("x", "db-backup", { nowMs: 0 })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("caps a storm: five pushes, one overflow, then silence until the window ends", async () => {
    const calls = stubFetch(async () => new Response("{}", { status: 200 }));
    const sent: (Promise<void> | null)[] = [];
    for (let i = 0; i < PUSH_STORM_LIMIT + 3; i++) {
      sent.push(pushNotificationForCondition(`t${i}`, "cache-warm", { channel: CHANNEL, nowMs: 1000 + i }));
    }
    await Promise.all(sent);
    expect(calls.map((c) => c.body.title)).toEqual(["t0", "t1", "t2", "t3", "t4", PUSH_OVERFLOW_TITLE]);
    await pushNotificationForCondition("late", "cache-warm", { channel: CHANNEL, nowMs: 1000 + PUSH_STORM_WINDOW_MS - 1 });
    expect(calls).toHaveLength(PUSH_STORM_LIMIT + 1);
    await pushNotificationForCondition("next window", "cache-warm", { channel: CHANNEL, nowMs: 1000 + PUSH_STORM_WINDOW_MS });
    expect(calls.at(-1)?.body.title).toBe("next window");
  });

  it("never throws or rejects: a refused fetch and an error status are a stderr line", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(pushNotificationForCondition("a", "foreign-keys", { channel: CHANNEL, nowMs: 0 })).resolves.toBeUndefined();
    stubFetch(async () => new Response("no", { status: 500 }));
    await expect(pushNotificationForCondition("b", "foreign-keys", { channel: CHANNEL, nowMs: 1 })).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledTimes(2);
    for (const call of err.mock.calls) expect(String(call[0])).not.toContain(CHANNEL.topic);
  });
});
