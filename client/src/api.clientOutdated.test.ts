import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_VERSION, API_VERSION_HEADER } from "nw-tracker-contracts/dto/apiConstants";
import { api } from "./api";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

describe("request(): the API version", () => {
  let reload: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    reload = vi.fn();
    fetchMock = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("sessionStorage", memoryStorage());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("names the version the client was built for on every request", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ stamp: null, moves: null, client_build: null })));
    await api.liveQuotesStamp(null);
    const headers = new Headers((fetchMock.mock.calls[0]![1] as RequestInit).headers);
    expect(headers.get(API_VERSION_HEADER)).toBe(String(API_VERSION));
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("reloads once per served version on client_outdated, then only reports it", async () => {
    const outdated = () =>
      new Response(JSON.stringify({ error: "client_outdated", api_version: API_VERSION + 1 }), { status: 409 });
    fetchMock.mockImplementation(async () => outdated());
    await expect(api.liveQuotesStamp(null)).rejects.toThrow();
    expect(reload).toHaveBeenCalledTimes(1);
    // The client loaded after the reload is still outdated: no reload loop.
    await expect(api.liveQuotesStamp(null)).rejects.toThrow();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload on any other 409", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "conflict" }), { status: 409 }));
    await expect(api.liveQuotesStamp(null)).rejects.toThrow("conflict");
    expect(reload).not.toHaveBeenCalled();
  });
});
