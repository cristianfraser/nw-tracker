/**
 * The network and console logs of a browser session (docs/ingest-diagnostics-plan.md §5.2): every
 * request event of a page — asked, answered, failed — on every host but third-party noise, each
 * frame navigation, and the page's console errors, appended to the run's trace as they happen.
 *
 * Observation, never the job: no handler throws or waits. Never a header, a body or a query string.
 */
import type { Page } from "playwright-core";
import { log } from "./log.js";
import { networkLine, type NetworkLine, type TraceWriter } from "./trace.js";

/**
 * Third-party traffic the logs leave out.
 *
 * The first Lider capture was overwhelmingly analytics beacons and Cloudflare challenge internals,
 * with the bank's own calls buried among them — and the challenge URLs carry tokens long enough to
 * break filenames. None of it is ever the data we came for.
 */
const NOISE_PATTERNS: RegExp[] = [
  /\/cdn-cgi\//i, // Cloudflare challenge platform (Turnstile)
  /google-analytics|googletagmanager|doubleclick|gstatic|google\.com/i,
  /dynatrace|ruxit|\/rum\b/i,
  /evergage|salesforce|onsiteData/i,
  /hotjar|newrelic|facebook|adobedc|cloudflareinsights|sentry/i,
  /\/collect(\?|$)/i,
];

export function isThirdPartyNoise(url: string): boolean {
  return NOISE_PATTERNS.some((pattern) => pattern.test(url));
}

/** Resource types whose successful loads say nothing about a failed run; a failed one is still logged. */
const QUIET_RESOURCE_TYPES = new Set(["image", "font", "media"]);

export type PageLogOptions = {
  /** The step in progress when an event lands. */
  step: () => string | null;
  /** Applied to each line before it is written (the recorder's secret redaction). */
  redact?: <T>(value: T) => T;
};

const attached = new WeakMap<Page, Set<TraceWriter>>();

/** Start logging `page` into `trace`. A page already logged into that trace is left alone. */
export function attachPageLog(page: Page, trace: TraceWriter, opts: PageLogOptions): void {
  const writers = attached.get(page) ?? new Set<TraceWriter>();
  if (writers.has(trace)) return;
  writers.add(trace);
  attached.set(page, writers);
  const redact = opts.redact ?? (<T>(value: T): T => value);

  const guard = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      log(`page log skipped a ${what} (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  };
  const network = (url: string, build: () => NetworkLine | null): void => {
    if (isThirdPartyNoise(url)) return;
    const line = build();
    if (line) trace.writeNetwork(redact(line), opts.step());
  };

  page.on("request", (request) => {
    guard("request", () => {
      const resource_type = request.resourceType();
      if (QUIET_RESOURCE_TYPES.has(resource_type)) return;
      network(request.url(), () => networkLine("request", request.url(), { method: request.method(), resource_type }));
    });
  });
  page.on("requestfailed", (request) => {
    guard("failed request", () => {
      network(request.url(), () =>
        networkLine("failed", request.url(), {
          method: request.method(),
          resource_type: request.resourceType(),
          failure: request.failure()?.errorText ?? null,
        })
      );
    });
  });
  page.on("response", (response) => {
    guard("response", () => {
      const request = response.request();
      const resource_type = request.resourceType();
      if (QUIET_RESOURCE_TYPES.has(resource_type) && response.status() < 400) return;
      network(response.url(), () =>
        networkLine("response", response.url(), {
          method: request.method(),
          resource_type,
          status: response.status(),
          content_type: response.headers()["content-type"] ?? null,
        })
      );
    });
  });
  page.on("framenavigated", (frame) => {
    guard("navigation", () => {
      network(frame.url(), () => networkLine("navigated", frame.url(), { frame: frame.parentFrame() ? "sub" : "main" }));
    });
  });
  page.on("console", (message) => {
    guard("console message", () => {
      const type = message.type();
      if (type !== "error" && type !== "warning") return;
      trace.writeConsole(redact({ type, text: message.text(), url: message.location().url || null }), opts.step());
    });
  });
  page.on("pageerror", (error) => {
    guard("page error", () => {
      trace.writeConsole(redact({ type: "pageerror", text: error.message }), opts.step());
    });
  });
}
