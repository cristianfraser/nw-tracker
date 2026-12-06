import { describe, expect, it } from "vitest";
import { ingestAuthConfigFromEnv, ingestAuthMiddleware, isLoopbackAddress } from "./ingestAuth.js";

describe("ingestAuthMiddleware", () => {
  /** Express-shaped doubles: the guard reads the socket address and the auth header. */
  function run(
    config: Parameters<typeof ingestAuthMiddleware>[0],
    remoteAddress: string,
    authorization?: string,
    extraHeaders: Record<string, string> = {}
  ) {
    let nexted = false;
    let statusCode: number | null = null;
    let body: unknown = null;
    const res = {
      status(code: number) {
        statusCode = code;
        return { json: (payload: unknown) => void (body = payload) };
      },
    };
    const req = { socket: { remoteAddress }, headers: { ...(authorization ? { authorization } : {}), ...extraHeaders } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ingestAuthMiddleware(config)(req as any, res as any, () => void (nexted = true));
    return { nexted, statusCode, body };
  }

  const local = { token: null, allowRemote: false, demoMode: false };

  it("lets local connections through and refuses remote ones", () => {
    for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect(run(local, addr).nexted).toBe(true);
    }
    const remote = run(local, "192.168.1.20");
    expect(remote.statusCode).toBe(403);
    expect(remote.body).toMatchObject({ error: "ingest_forbidden" });
  });

  it("checks the bearer token when one is set, remote allowed only with it", () => {
    const withToken = { token: "abc", allowRemote: true, demoMode: false };
    expect(run(withToken, "10.0.0.5", "Bearer abc").nexted).toBe(true);
    expect(run(withToken, "10.0.0.5", "Bearer abd").statusCode).toBe(401);
    expect(run(withToken, "127.0.0.1").statusCode).toBe(401);
  });

  it("refuses a request a same-machine proxy forwarded, even with the token", () => {
    // Caddy / `tailscale serve` connect from 127.0.0.1 and name the client in a forwarding header.
    for (const header of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
      const r = run(local, "127.0.0.1", undefined, { [header]: "100.64.0.7" });
      expect(r.statusCode, header).toBe(403);
      expect(r.body).toMatchObject({ error: "ingest_forbidden" });
    }
    const withToken = { token: "abc", allowRemote: false, demoMode: false };
    expect(run(withToken, "127.0.0.1", "Bearer abc", { "x-forwarded-for": "100.64.0.7" }).statusCode).toBe(403);
    expect(run(withToken, "127.0.0.1", "Bearer abc").nexted).toBe(true);
    // A feeder allowed remotely may come through a proxy, with its token.
    const remote = { token: "abc", allowRemote: true, demoMode: false };
    expect(run(remote, "127.0.0.1", "Bearer abc", { "x-forwarded-for": "100.64.0.7" }).nexted).toBe(true);
  });

  it("refuses everything in demo mode", () => {
    const r = run({ ...local, demoMode: true }, "127.0.0.1");
    expect(r.statusCode).toBe(403);
    expect(r.body).toMatchObject({ error: "ingest_disabled" });
  });
});

describe("ingestAuthConfigFromEnv", () => {
  it("defaults to local-only without a token", () => {
    expect(ingestAuthConfigFromEnv({})).toEqual({ token: null, allowRemote: false, demoMode: false });
  });

  it("refuses remote access without a token", () => {
    expect(() => ingestAuthConfigFromEnv({ INGEST_ALLOW_REMOTE: "1" })).toThrow(/INGEST_TOKEN/);
    expect(
      ingestAuthConfigFromEnv({ INGEST_ALLOW_REMOTE: "1", INGEST_TOKEN: " t " })
    ).toEqual({ token: "t", allowRemote: true, demoMode: false });
  });

  it("reads the demo from the deployment profile, not from the env it is handed", () => {
    const before = process.env.DEMO_MODE;
    try {
      delete process.env.DEMO_MODE;
      expect(ingestAuthConfigFromEnv({ DEMO_MODE: "1" }).demoMode).toBe(false);
      process.env.DEMO_MODE = "1";
      expect(ingestAuthConfigFromEnv({}).demoMode).toBe(true);
    } finally {
      if (before === undefined) delete process.env.DEMO_MODE;
      else process.env.DEMO_MODE = before;
    }
  });
});

describe("isLoopbackAddress", () => {
  it("does not treat a missing address as local", () => {
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});
