import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertInsideCfraser,
  contextOfError,
  maskTokens,
  maskUrlPath,
  networkLine,
  pruneTraces,
  sanitizeHtml,
  StepContext,
  TraceWriter,
  withErrorContext,
} from "./trace.js";

let root = "";
const previous = process.env.CFRASER_CSV_DIR;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-trace-"));
  process.env.CFRASER_CSV_DIR = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
  else process.env.CFRASER_CSV_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("StepContext", () => {
  it("stamps a throw with the frames at the throw, then pops them", async () => {
    const ctx = new StepContext();
    const err = await ctx
      .run({ card: "·0001" }, () => ctx.run({ currency: "USD", slide: 2 }, async () => { throw new Error("backend returned 16"); }))
      .catch((e: unknown) => e);
    expect(contextOfError(err)).toBe("card ·0001 › currency USD slide 2");
    expect(withErrorContext("backend returned 16", err)).toBe("backend returned 16 [card ·0001 › currency USD slide 2]");
    expect(ctx.describe()).toBe("");
  });

  it("adds the context once and nothing without one", async () => {
    const ctx = new StepContext();
    const err = await ctx.run({ a: 1 }, () => ctx.run({ b: 2 }, async () => { throw new Error("x"); })).catch((e: unknown) => e);
    const once = withErrorContext("x", err);
    expect(withErrorContext(once, err)).toBe(once);
    expect(withErrorContext("plain", new Error("no context"))).toBe("plain");
  });
});

describe("redaction", () => {
  it("masks bearer and JWT-shaped tokens", () => {
    expect(maskTokens("Error al validar token: Bearer abcdefghijklmnop12345 expired")).toBe("Error al validar token: Bearer «token» expired");
    expect(maskTokens("t=eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.sig_abc-123 end")).toBe("t=«token» end");
  });

  it("masks the value under a token-named JSON key", () => {
    expect(maskTokens('{"access_token":"abc","id_token": "def","x":"keep"}')).toBe('{"access_token":"«token»","id_token": "«token»","x":"keep"}');
  });

  it("drops script contents and password values from HTML", () => {
    const html = '<body><script>var t="secret"</script><input type="password" name="p" value="hunter2"><p>ok</p></body>';
    const out = sanitizeHtml(html);
    expect(out).not.toContain("secret");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("<p>ok</p>");
  });
});

describe("TraceWriter", () => {
  it("writes gzipped, masked calls under cfraser/<site>-traces/<stamp>/", () => {
    const w = new TraceWriter("santander", "2026-12-03T22-00-00");
    expect(w.dir).toBe(path.join(root, "santander-traces", "2026-12-03T22-00-00"));
    w.writeCall({ responseBody: { m: "Bearer abcdefghijklmnop12345" } }, "consultaUltimosMovimientos", "card-movements", "card ·0001");
    const [file] = fs.readdirSync(w.dir);
    const text = zlib.gunzipSync(fs.readFileSync(path.join(w.dir, file!))).toString();
    expect(text).toContain("card-movements");
    expect(text).toContain("card ·0001");
    expect(text).not.toContain("abcdefghijklmnop12345");
  });

  it("marks a failed run and refuses any path outside cfraser", () => {
    const w = new TraceWriter("santander", "s1");
    w.finish({ ok: false });
    expect(fs.existsSync(path.join(w.dir, "FAILED"))).toBe(true);
    expect(() => assertInsideCfraser(path.join(os.tmpdir(), "elsewhere"))).toThrow(/outside/);
    expect(() => new TraceWriter("../../escape", "s")).toThrow(/outside/);
  });

  it("keeps a route fragment of a navigation and drops any other", () => {
    expect(networkLine("navigated", "https://bank.example.test/cb#access_token=abc123", { frame: "main" })?.path).toBe("/cb");
  });

  it("prunes successful runs after 7 days and failed ones after 60", () => {
    const okRun = new TraceWriter("santander", "old-ok");
    okRun.finish({ ok: true });
    const failedRun = new TraceWriter("santander", "old-failed");
    failedRun.finish({ ok: false });
    const fresh = new TraceWriter("santander", "fresh");
    const day = 86_400_000;
    const age = (dir: string, days: number) => fs.utimesSync(dir, new Date(Date.now() - days * day), new Date(Date.now() - days * day));
    // A run killed before its summary is kept like a failed one.
    const killed = new TraceWriter("santander", "old-killed");
    age(okRun.dir, 8);
    age(failedRun.dir, 30);
    age(killed.dir, 30);
    expect(pruneTraces("santander")).toEqual(["old-ok"]);
    fs.rmSync(killed.dir, { recursive: true });
    age(failedRun.dir, 61);
    expect(pruneTraces("santander")).toEqual(["old-failed"]);
    expect(fs.existsSync(fresh.dir)).toBe(true);
  });
});

describe("network and console logs", () => {
  it("keeps host and path, never the query; a navigation keeps its route", () => {
    expect(networkLine("request", "https://api.example.test/v1/saldos?rut=1-9&token=abc", { method: "GET", resource_type: "xhr" })).toEqual({
      event: "request",
      host: "api.example.test",
      path: "/v1/saldos",
      method: "GET",
      resource_type: "xhr",
    });
    expect(networkLine("navigated", "https://bank.example.test/frame/#/public/login?returnUrl=%2Fprivate", { frame: "main" })?.path).toBe(
      "/frame/#/public/login"
    );
    expect(networkLine("response", "https://bank.example.test/a#/route?x=1", { status: 200 })?.path).toBe("/a");
    expect(networkLine("request", "data:text/plain,hello")).toBeNull();
    expect(networkLine("navigated", "about:blank")).toBeNull();
  });

  it("cuts a long path segment to a prefix and a hash, and masks a token in the path", () => {
    const blob = "a".repeat(200);
    const cut = maskUrlPath(`/challenge/${blob}/done`);
    expect(cut).toMatch(/^\/challenge\/a{24}…[0-9a-f]{8}\/done$/);
    expect(maskUrlPath(`/challenge/${"b".repeat(200)}/done`)).not.toBe(cut);
    expect(maskUrlPath("/v1/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart")).toBe("/v1/«token»");
  });

  it("appends each line as it happens, so a killed run keeps them, and gzips at the end", () => {
    const w = new TraceWriter("santander", "s-net");
    w.writeNetwork({ event: "request", host: "api.example.test", path: "/v1/saldos", method: "POST", resource_type: "xhr" }, "login");
    w.writeNetwork({ event: "failed", host: "api.example.test", path: "/v1/saldos", method: "POST", resource_type: "xhr", failure: "net::ERR_ABORTED" }, "login");
    w.writeConsole({ type: "error", text: `boom Bearer abcdefghijklmnop12345 ${"x".repeat(5000)}`, url: "https://bank.example.test/main.js?v=3" }, null);
    const plain = fs.readFileSync(path.join(w.dir, "network.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(plain.map((l) => [l.step, l.event, l.failure ?? null])).toEqual([
      ["login", "request", null],
      ["login", "failed", "net::ERR_ABORTED"],
    ]);
    expect(typeof plain[0]?.at).toBe("string");

    w.finish({ ok: true });
    expect(fs.existsSync(path.join(w.dir, "network.jsonl"))).toBe(false);
    expect(zlib.gunzipSync(fs.readFileSync(path.join(w.dir, "network.jsonl.gz"))).toString().trim().split("\n")).toHaveLength(2);
    const consoleLine = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(w.dir, "console.jsonl.gz"))).toString()) as Record<string, string>;
    expect(consoleLine.text).not.toContain("abcdefghijklmnop12345");
    expect(consoleLine.text?.length).toBe(2000);
    expect(consoleLine.url).toBe("https://bank.example.test/main.js");
  });

  it("the summary says what happened to each data endpoint's requests", () => {
    const w = new TraceWriter("santander", "s-tally");
    const call = { host: "api.example.test", path: "/v1/saldos", method: "GET", resource_type: "xhr" };
    w.writeNetwork({ event: "request", ...call }, "home");
    w.writeNetwork({ event: "response", ...call, status: 500, content_type: "text/html" }, "home");
    w.writeNetwork({ event: "request", ...call }, "home");
    w.writeNetwork({ event: "failed", ...call, failure: "net::ERR_TIMED_OUT" }, "home");
    w.writeNetwork({ event: "request", host: "bank.example.test", path: "/main.js", method: "GET", resource_type: "script" }, "home");
    w.finish({ ok: false });
    const summary = JSON.parse(fs.readFileSync(path.join(w.dir, "summary.json"), "utf8")) as { endpoints: unknown };
    expect(summary.endpoints).toEqual({ "api.example.test/saldos": { requests: 2, statuses: { "500": 1 }, failed: 1 } });
  });

  it("a log that cannot be written never throws", () => {
    const w = new TraceWriter("santander", "s-gone");
    fs.rmSync(w.dir, { recursive: true, force: true });
    expect(() => w.writeNetwork({ event: "request", host: "h.example.test", path: "/" }, null)).not.toThrow();
    expect(() => w.writeConsole({ type: "error", text: "x" }, null)).not.toThrow();
    expect(() => w.finish({ ok: true })).not.toThrow();
  });
});
