import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clientBuildIdFromAssetUrls,
  noteServedClientBuild,
  reloadStaleTabAfterFailedRead,
  reloadStaleTabOnNavigation,
  reloadStaleTabWhenHidden,
  resetClientBuildForTests,
  stopHiddenRetry,
} from "./clientBuild";

type ClientBuildIdCase = { note: string; urls: string[]; id: string | null };
const cases = JSON.parse(
  fs.readFileSync(
    fileURLToPath(new URL("../../server/src/test/clientBuildIdCases.json", import.meta.url)),
    "utf-8"
  )
) as ClientBuildIdCase[];

describe("clientBuildIdFromAssetUrls (shared case table with the server)", () => {
  it.each(cases)("$note", (c) => {
    expect(clientBuildIdFromAssetUrls(c.urls)).toBe(c.id);
  });
});

describe("reload gate (server must be up)", () => {
  const OWN = "/assets/own.js";
  const NEW = "/assets/new.js";
  const reload = vi.fn();
  const storage = new Map<string, string>();
  const doc = { visibilityState: "hidden" as "hidden" | "visible" };

  function health(body: unknown, status = 200): Response {
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }
  const flush = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    reload.mockReset();
    storage.clear();
    doc.visibilityState = "hidden";
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("document", doc);
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    });
    resetClientBuildForTests(OWN);
    noteServedClientBuild(NEW);
  });
  afterEach(() => {
    resetClientBuildForTests(null);
  });

  it("reloads on navigation when health is up, writing the guard first", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => health({ ok: true, client_build: NEW })));
    reloadStaleTabOnNavigation();
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.get("nw-tracker.clientBuildReloadedFor")).toBe(NEW);
  });

  it("stays stale while the server is down, then reloads at the next trigger", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("down"))
      .mockResolvedValueOnce(health("<html>bad gateway</html>", 502))
      .mockResolvedValueOnce(health("not json"))
      .mockResolvedValueOnce(health({ ok: false }))
      .mockResolvedValue(health({ ok: true, client_build: null }));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 4; i++) {
      reloadStaleTabOnNavigation();
      await flush();
    }
    expect(reload).not.toHaveBeenCalled();
    expect(storage.size).toBe(0);
    reloadStaleTabOnNavigation();
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.get("nw-tracker.clientBuildReloadedFor")).toBe(NEW);
  });

  it("clears the stale state when health reports this tab's own build", async () => {
    const fetchMock = vi.fn(async () => health({ ok: true, client_build: OWN }));
    vi.stubGlobal("fetch", fetchMock);
    reloadStaleTabOnNavigation();
    await flush();
    expect(reload).not.toHaveBeenCalled();
    reloadStaleTabOnNavigation();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reloads for the build health reports when it differs from the stamp's", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => health({ ok: true, client_build: "/assets/newer.js" })));
    reloadStaleTabAfterFailedRead();
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.get("nw-tracker.clientBuildReloadedFor")).toBe("/assets/newer.js");
  });

  it("shares one probe between concurrent triggers and reloads once", async () => {
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    vi.stubGlobal("fetch", fetchMock);
    reloadStaleTabOnNavigation();
    reloadStaleTabAfterFailedRead();
    reloadStaleTabWhenHidden();
    resolve(health({ ok: true, client_build: NEW }));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the tab is not stale", async () => {
    resetClientBuildForTests(OWN);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    reloadStaleTabOnNavigation();
    reloadStaleTabAfterFailedRead();
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("probes with backoff while hidden and reloads once the server is up", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("down"))
      .mockRejectedValueOnce(new TypeError("down"))
      .mockRejectedValueOnce(new TypeError("down"))
      .mockResolvedValue(health({ ok: true, client_build: NEW }));
    vi.stubGlobal("fetch", fetchMock);
    reloadStaleTabWhenHidden();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("caps the backoff at 30 s and stops when the tab becomes visible", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("down"));
    vi.stubGlobal("fetch", fetchMock);
    reloadStaleTabWhenHidden();
    for (const wait of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(wait);
    }
    expect(fetchMock).toHaveBeenCalledTimes(7);
    doc.visibilityState = "visible";
    stopHiddenRetry();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(reload).not.toHaveBeenCalled();
  });
});
