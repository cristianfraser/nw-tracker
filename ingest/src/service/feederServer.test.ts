import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SOURCE_IDS, type IngestRunCompletion, type IngestRunKind, type MailDueAnswer, type SourceSwitches } from "nw-tracker-contracts";
import { createFeederServer, reportWithRetry, type FeederDeps } from "./feederServer.js";

const DONE: IngestRunCompletion = {
  started_at: "2026-09-30T01:00:00.000Z",
  finished_at: "2026-09-30T01:10:00.000Z",
  exit_code: 0,
  steps: [{ label: "fetch Santander", ok: true, seconds: 600 }],
  dry_run: false,
  activity: false,
  santander: { mode: "nightly", outcome: "ok", note: null },
  santander_state: {
    last_attempt_at: null,
    last_success_at: null,
    login_latched: false,
  },
  lider: { mode: "nightly", outcome: "ok", note: null },
  lider_state: { last_attempt_at: "2026-09-30T01:05:00.000Z", last_success_at: "2026-09-30T01:05:00.000Z", latched: null },
};

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

/** A service whose run finishes when the test says so. */
async function start(over: Partial<FeederDeps> = {}) {
  const reports: { runId: number; completion: IngestRunCompletion }[] = [];
  let release: (c: IngestRunCompletion) => void = () => {};
  const runs: { kind: IngestRunKind; runId: number }[] = [];
  const feeder = createFeederServer({
    run: (request) => {
      runs.push({ kind: request.kind, runId: request.run_id });
      return new Promise((resolve) => (release = resolve));
    },
    report: async (runId, completion) => void reports.push({ runId, completion }),
    santanderState: () => DONE.santander_state,
    liderState: () => DONE.lider_state!,
    sourceSwitches: () => ({}),
    log: () => {},
    ...over,
  });
  await new Promise<void>((r) => feeder.server.listen(0, "127.0.0.1", () => r()));
  close = () => new Promise((r) => feeder.server.close(() => r()));
  const base = `http://127.0.0.1:${(feeder.server.address() as AddressInfo).port}`;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/runs`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { feeder, base, post, runs, reports, finish: (c: IngestRunCompletion) => release(c) };
}

describe("feeder server", () => {
  it("accepts a run at once, refuses a second while it runs, and reports the first when it ends", async () => {
    const s = await start();
    const first = await s.post({ run_id: 7, kind: "nightly", reason: "22:00 slot, on time", santander_fetch: null });
    expect(first.status).toBe(202);
    expect(s.runs).toEqual([{ kind: "nightly", runId: 7 }]);

    const second = await s.post({ run_id: 8, kind: "hourly", reason: ":30 slot", santander_fetch: null });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "busy", running: { run_id: 7, kind: "nightly" } });
    expect(await (await fetch(`${s.base}/health`)).json()).toMatchObject({ ok: true, running: { run_id: 7 } });

    s.finish(DONE);
    await s.feeder.idle();
    expect(s.reports).toEqual([{ runId: 7, completion: DONE }]);
    expect((await s.post({ run_id: 8, kind: "hourly", reason: ":30 slot", santander_fetch: null })).status).toBe(202);
  });

  it("answers the source switches as they are at that moment, also while a run is on", async () => {
    let lider = false;
    const switches = () => Object.fromEntries(SOURCE_IDS.map((s) => [s, s === "lider" ? lider : true])) as SourceSwitches;
    const s = await start({ sourceSwitches: () => ({ source_switches: switches() }) });
    const ask = async () => ((await (await fetch(`${s.base}/source-switches`)).json()) as { source_switches: SourceSwitches }).source_switches.lider;
    expect(await ask()).toBe(false);
    await s.post({ run_id: 7, kind: "hourly", reason: "vitest", santander_fetch: null });
    lider = true;
    expect(await ask()).toBe(true);
    s.finish(DONE);
    await s.feeder.idle();
  });

  it("stays free for the next run when a crashed run's bank facts cannot be read", async () => {
    const s = await start({
      run: () => Promise.reject(new Error("runner crashed")),
      santanderState: () => {
        throw new Error("unreadable .santander-login-rejected.json");
      },
    });
    expect((await s.post({ run_id: 9, kind: "hourly", reason: ":30 slot", santander_fetch: null })).status).toBe(202);
    await s.feeder.idle();
    expect(s.feeder.current()).toBeNull();
    expect(s.reports).toEqual([]);
    expect((await s.post({ run_id: 10, kind: "hourly", reason: ":30 slot", santander_fetch: null })).status).toBe(202);
  });

  it("states the switches in the report of a run that could not start", async () => {
    const source_switches = Object.fromEntries(SOURCE_IDS.map((s) => [s, s === "mail"])) as SourceSwitches;
    const s = await start({ run: () => Promise.reject(new Error("runner crashed")), sourceSwitches: () => ({ source_switches }) });
    expect((await s.post({ run_id: 11, kind: "hourly", reason: ":30 slot", santander_fetch: null })).status).toBe(202);
    await s.feeder.idle();
    expect(s.reports).toEqual([{ runId: 11, completion: expect.objectContaining({ exit_code: 127, source_switches }) }]);
  });

  it("never runs a run id twice: a repeated request is answered, not run again", async () => {
    const s = await start();
    const request = { run_id: 50, kind: "nightly", reason: "22:00 slot", santander_fetch: null };
    expect((await s.post(request)).status).toBe(202);
    // The server's first answer timed out; it asks again with the same id while the run is going.
    expect((await s.post(request)).status).toBe(202);
    expect(s.runs).toEqual([{ kind: "nightly", runId: 50 }]);
    s.finish(DONE);
    await s.feeder.idle();
    const again = await s.post(request);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "already_ran", run_id: 50 });
    expect(s.runs).toHaveLength(1);
    expect(s.reports).toHaveLength(1);
  });

  it("refuses a malformed request and a wrong token", async () => {
    const s = await start({ token: "abc" });
    expect((await s.post({ run_id: 7, kind: "weekly", reason: "x", santander_fetch: null }, { authorization: "Bearer abc" })).status).toBe(400);
    expect((await s.post({ run_id: 7, kind: "nightly", reason: "x", santander_fetch: null }, { authorization: "Bearer abd" })).status).toBe(401);
    expect((await s.post({ run_id: 7, kind: "nightly", reason: "x", santander_fetch: null }, { authorization: "Bearer abc" })).status).toBe(202);
  });

  it("heartbeats the run's queue job while it runs, and stops when it ends", async () => {
    const beats: number[] = [];
    const s = await start({ heartbeat: async (jobId) => void beats.push(jobId), heartbeatMs: 10 });
    expect((await s.post({ run_id: 11, job_id: 42, kind: "nightly", reason: "x", santander_fetch: null })).status).toBe(202);
    await vi.waitFor(() => expect(beats.length).toBeGreaterThanOrEqual(2), { timeout: 5000, interval: 5 });
    expect(new Set(beats)).toEqual(new Set([42]));
    s.finish(DONE);
    await s.feeder.idle();
    const after = beats.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(beats.length).toBe(after);
  });

  it("keeps running when a heartbeat fails, and sends none for a run without a job", async () => {
    const logs: string[] = [];
    let calls = 0;
    const s = await start({
      heartbeat: async () => {
        calls++;
        throw new Error("ECONNREFUSED");
      },
      heartbeatMs: 10,
      log: (m) => logs.push(m),
    });
    expect((await s.post({ run_id: 12, kind: "hourly", reason: "x", santander_fetch: null })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(0);
    s.finish(DONE);
    await s.feeder.idle();
    expect((await s.post({ run_id: 13, job_id: 5, kind: "hourly", reason: "x", santander_fetch: null })).status).toBe(202);
    await vi.waitFor(() => expect(logs.some((l) => /heartbeat for job 5 failed/.test(l))).toBe(true), { timeout: 5000, interval: 5 });
    expect(calls).toBeGreaterThan(0);
    s.finish(DONE);
    await s.feeder.idle();
    expect(s.reports.map((r) => r.runId)).toEqual([12, 13]);
  });

  it("reports a runner that could not start as a failure", async () => {
    const s = await start({
      run: async () => {
        throw new Error("spawn /bin/bash ENOENT");
      },
    });
    expect((await s.post({ run_id: 9, kind: "hourly", reason: "x", santander_fetch: null })).status).toBe(202);
    await s.feeder.idle();
    expect(s.reports[0]).toMatchObject({ runId: 9, completion: { exit_code: 127, steps: null } });
  });
});

describe("POST /mail/due", () => {
  const ANSWER: MailDueAnswer = { due: [{ atom: "santander-docs", reason: "new mail (1)" }], ms: 12 };
  const ask = (base: string) => fetch(`${base}/mail/due`, { method: "POST" });

  it("is 404 without a probe", async () => {
    const s = await start();
    expect((await ask(s.base)).status).toBe(404);
  });

  it("answers the probe's answer", async () => {
    const s = await start({ mailDue: async () => ANSWER });
    const res = await ask(s.base);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(ANSWER);
  });

  it("is 409 while a mail run is current, and probes again after it", async () => {
    let probes = 0;
    const s = await start({ mailDue: async () => (probes++, ANSWER) });
    await s.post({ run_id: 21, kind: "mail", reason: "due", santander_fetch: null });
    const busy = await ask(s.base);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "mail_run_running" });
    expect(probes).toBe(0);
    s.finish(DONE);
    await s.feeder.idle();
    expect((await ask(s.base)).status).toBe(200);
  });

  it("is 409 while one mail unit runs by hand, which also writes the probe's state", async () => {
    let probes = 0;
    const s = await start({ mailDue: async () => (probes++, ANSWER) });
    await s.post({ run_id: 22, kind: "unit", poll: "mail", unit: "mail", reason: "by hand", santander_fetch: null });
    expect((await ask(s.base)).status).toBe(409);
    expect(probes).toBe(0);
    s.finish(DONE);
    await s.feeder.idle();
    expect((await ask(s.base)).status).toBe(200);
  });

  it("is 502 when the probe throws", async () => {
    const s = await start({
      mailDue: async () => {
        throw new Error("imap down");
      },
    });
    const res = await ask(s.base);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "probe_failed", message: "imap down" });
  });

  it("answers what the stored state makes due when the probe throws, naming the failure", async () => {
    const s = await start({
      mailDue: async () => {
        throw new Error("imap down");
      },
      mailDueFallback: () => [{ atom: "broker-fetch", reason: "last good run 61 min ago" }],
    });
    const res = await ask(s.base);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ due: [{ atom: "broker-fetch", reason: "last good run 61 min ago" }], probe_error: "imap down" });
  });

  it("concurrent calls share one probe", async () => {
    let probes = 0;
    let release: (a: MailDueAnswer) => void = () => {};
    const s = await start({ mailDue: () => (probes++, new Promise<MailDueAnswer>((r) => (release = r))) });
    const a = ask(s.base);
    const b = ask(s.base);
    await vi.waitFor(() => expect(probes).toBe(1));
    release(ANSWER);
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(probes).toBe(1);
  });
});

describe("reportWithRetry", () => {
  it("retries while the server is down, then stops", async () => {
    let calls = 0;
    const logs: string[] = [];
    await reportWithRetry(
      async () => {
        calls++;
        if (calls < 3) throw new Error("ECONNREFUSED");
      },
      7,
      DONE,
      (m) => logs.push(m),
      [1, 1, 1]
    );
    expect(calls).toBe(3);
    calls = -100;
    await reportWithRetry(async () => void (calls++, (() => { throw new Error("down"); })()), 8, DONE, (m) => logs.push(m), [1]);
    expect(logs.at(-1)).toMatch(/giving up/);
  });

  it("hands the last error to onGiveUp when it gives up, and only then", async () => {
    const given: unknown[] = [];
    const onGiveUp = async (err: unknown) => void given.push(err);
    await reportWithRetry(async () => undefined, 9, DONE, () => undefined, [1], onGiveUp);
    expect(given).toEqual([]);
    const down = new Error("ECONNREFUSED");
    await reportWithRetry(async () => { throw down; }, 9, DONE, () => undefined, [1], onGiveUp);
    expect(given).toEqual([down]);
  });
});
