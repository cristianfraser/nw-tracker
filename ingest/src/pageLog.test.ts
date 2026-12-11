import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachPageLog } from "./pageLog.js";
import { TraceWriter } from "./trace.js";

let root = "";
const previous = process.env.CFRASER_CSV_DIR;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-pagelog-"));
  process.env.CFRASER_CSV_DIR = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
  else process.env.CFRASER_CSV_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function request(url: string, resourceType: string, failure: string | null = null) {
  return { url: () => url, method: () => "GET", resourceType: () => resourceType, failure: () => (failure ? { errorText: failure } : null) };
}

function response(url: string, resourceType: string, status: number, contentType: string) {
  return { url: () => url, status: () => status, headers: () => ({ "content-type": contentType }), request: () => request(url, resourceType) };
}

function lines(w: TraceWriter, file: string): Record<string, unknown>[] {
  const full = path.join(w.dir, file);
  if (!fs.existsSync(full)) return [];
  return fs.readFileSync(full, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("attachPageLog", () => {
  it("logs requests, answers, failures and navigations of every host, with the step they landed in", () => {
    const page = new EventEmitter();
    const w = new TraceWriter("santander", "s1");
    let step: string | null = "login";
    attachPageLog(page as unknown as Page, w, { step: () => step });

    page.emit("request", request("https://api.example.test/v1/saldos?rut=1-9", "xhr"));
    page.emit("response", response("https://api.example.test/v1/saldos?rut=1-9", "xhr", 502, "text/html"));
    step = "home";
    page.emit("requestfailed", request("https://other.example.test/v2/saldos", "fetch", "net::ERR_FAILED"));
    page.emit("framenavigated", { url: () => "https://bank.example.test/app/#/public/login?returnUrl=x", parentFrame: () => null });

    expect(lines(w, "network.jsonl").map((l) => [l.step, l.event, l.host, l.path, l.status ?? l.failure ?? l.frame ?? null])).toEqual([
      ["login", "request", "api.example.test", "/v1/saldos", null],
      ["login", "response", "api.example.test", "/v1/saldos", 502],
      ["home", "failed", "other.example.test", "/v2/saldos", "net::ERR_FAILED"],
      ["home", "navigated", "bank.example.test", "/app/#/public/login", "main"],
    ]);
  });

  it("leaves out third-party noise and quiet image loads, but keeps an image that failed", () => {
    const page = new EventEmitter();
    const w = new TraceWriter("santander", "s2");
    attachPageLog(page as unknown as Page, w, { step: () => null });

    page.emit("request", request("https://www.google-analytics.com/collect?v=1", "xhr"));
    page.emit("request", request("https://bank.example.test/logo.png", "image"));
    page.emit("response", response("https://bank.example.test/logo.png", "image", 200, "image/png"));
    page.emit("response", response("https://bank.example.test/hero.png", "image", 404, "text/html"));
    page.emit("requestfailed", request("https://bank.example.test/font.woff2", "font", "net::ERR_ABORTED"));

    expect(lines(w, "network.jsonl").map((l) => [l.event, l.path])).toEqual([
      ["response", "/hero.png"],
      ["failed", "/font.woff2"],
    ]);
  });

  it("keeps console errors and page errors, not plain logs; redacts through the given function", () => {
    const page = new EventEmitter();
    const w = new TraceWriter("santander", "s3");
    attachPageLog(page as unknown as Page, w, {
      step: () => "home",
      redact: <T>(value: T): T => JSON.parse(JSON.stringify(value).split("hunter2").join("«redacted»")) as T,
    });

    page.emit("console", { type: () => "log", text: () => "hello", location: () => ({ url: "" }) });
    page.emit("console", { type: () => "error", text: () => "failed with hunter2", location: () => ({ url: "https://bank.example.test/main.js?v=1" }) });
    page.emit("pageerror", new Error("x is not a function"));

    expect(lines(w, "console.jsonl").map((l) => [l.type, l.text, l.url ?? null])).toEqual([
      ["error", "failed with «redacted»", "https://bank.example.test/main.js"],
      ["pageerror", "x is not a function", null],
    ]);
  });

  it("logs a page once per trace, and a handler that throws never reaches the page", () => {
    const page = new EventEmitter();
    const w = new TraceWriter("santander", "s4");
    attachPageLog(page as unknown as Page, w, { step: () => null });
    attachPageLog(page as unknown as Page, w, { step: () => null });
    page.emit("request", request("https://api.example.test/v1/a", "xhr"));
    expect(lines(w, "network.jsonl")).toHaveLength(1);

    expect(() => page.emit("request", { url: () => { throw new Error("gone"); } })).not.toThrow();
  });
});
