import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertInsideCfraser,
  contextOfError,
  maskTokens,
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

  it("prunes successful runs after 7 days and failed ones after 60", () => {
    const okRun = new TraceWriter("santander", "old-ok");
    okRun.finish({ ok: true });
    const failedRun = new TraceWriter("santander", "old-failed");
    failedRun.finish({ ok: false });
    const fresh = new TraceWriter("santander", "fresh");
    const day = 86_400_000;
    const age = (dir: string, days: number) => fs.utimesSync(dir, new Date(Date.now() - days * day), new Date(Date.now() - days * day));
    age(okRun.dir, 8);
    age(failedRun.dir, 30);
    expect(pruneTraces("santander")).toEqual(["old-ok"]);
    age(failedRun.dir, 61);
    expect(pruneTraces("santander")).toEqual(["old-failed"]);
    expect(fs.existsSync(fresh.dir)).toBe(true);
  });
});
