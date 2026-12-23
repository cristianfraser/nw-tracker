import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoInteractionsSchema } from "nw-tracker-contracts/requests/usage";

/**
 * The analytics module opens its own SQLite file from `DEMO_ANALYTICS_DB` at first use, so the
 * env var has to be set before the module is imported — hence the dynamic import below.
 */
const tempDir = mkdtempSync(join(tmpdir(), "nw-demo-analytics-"));
process.env.DEMO_ANALYTICS_DB = join(tempDir, "analytics.db");
process.env.DEMO_ANALYTICS_SALT = "vitest-analytics-salt";

const {
  demoAnalyticsDb,
  clientAddress,
  cookieValue,
  isBotUserAgent,
  isOwnerRequest,
  DEMO_INTERACTIONS_PER_VISITOR_PER_DAY,
  recordDemoInteractions,
  recordDemoVisit,
  referrerOrigin,
  srcTagFromQuery,
  visitorKey,
  wakesDemoMarket,
} = await import("./demoAnalytics.js");
const { normalizeUsagePagePath } = await import("./usagePagePath.js");

const DAY = "2026-07-24";

function visit(overrides: Partial<Parameters<typeof recordDemoVisit>[0]> = {}) {
  recordDemoVisit({
    day: DAY,
    visitor: "v1",
    src: null,
    referrer: null,
    country: null,
    userAgent: "Mozilla/5.0",
    owner: false,
    ...overrides,
  });
}

beforeAll(() => {
  demoAnalyticsDb();
});

afterEach(() => {
  demoAnalyticsDb().exec("DELETE FROM demo_visits;");
});

afterAll(() => {
  demoAnalyticsDb().close();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("visitorKey", () => {
  it("is stable within a day and different across days (no cross-day correlation)", () => {
    const today = visitorKey("1.2.3.4", "UA", DAY);
    expect(visitorKey("1.2.3.4", "UA", DAY)).toBe(today);
    expect(visitorKey("1.2.3.4", "UA", "2026-07-25")).not.toBe(today);
  });

  it("separates different visitors and never contains the raw ip", () => {
    const a = visitorKey("1.2.3.4", "UA", DAY);
    expect(visitorKey("5.6.7.8", "UA", DAY)).not.toBe(a);
    expect(visitorKey("1.2.3.4", "OtherUA", DAY)).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toContain("1.2.3.4");
  });
});

describe("owner visits", () => {
  it("reads one cookie from the header", () => {
    expect(cookieValue("a=1; nw_demo_owner=abc%2B1; b=2", "nw_demo_owner")).toBe("abc+1");
    expect(cookieValue("a=1", "nw_demo_owner")).toBeNull();
    expect(cookieValue(undefined, "nw_demo_owner")).toBeNull();
  });

  it("recognizes the owner by cookie or code, only with a code configured", () => {
    const req = (cookie: string | undefined, owner?: string) =>
      ({ headers: { cookie }, query: owner ? { owner } : {} }) as never;
    process.env.DEMO_OWNER_CODE = "s3cret";
    try {
      expect(isOwnerRequest(req("nw_demo_owner=s3cret"))).toBe(true);
      expect(isOwnerRequest(req(undefined, "s3cret"))).toBe(true);
      expect(isOwnerRequest(req("nw_demo_owner=old-code"))).toBe(false);
      expect(isOwnerRequest(req(undefined, "guess"))).toBe(false);
    } finally {
      delete process.env.DEMO_OWNER_CODE;
    }
    expect(isOwnerRequest(req("nw_demo_owner=s3cret"))).toBe(false);
  });

  it("keeps a visit marked once any request carried the cookie", () => {
    visit();
    visit({ owner: true });
    visit();
    const row = demoAnalyticsDb()
      .prepare(`SELECT owner, request_count FROM demo_visits WHERE day = ? AND visitor = 'v1'`)
      .get(DAY);
    expect(row).toEqual({ owner: 1, request_count: 3 });
  });
});

describe("clientAddress", () => {
  it("takes Cloudflare's client address over the proxy hop", () => {
    const req = (headers: Record<string, string>, ip: string) => ({ headers, ip }) as never;
    expect(clientAddress(req({ "cf-connecting-ip": "9.9.9.9" }, "172.70.1.2"))).toBe("9.9.9.9");
    expect(clientAddress(req({}, "172.70.1.2"))).toBe("172.70.1.2");
  });
});

describe("request classification", () => {
  it("flags crawlers, uptime pings and empty user agents as bots", () => {
    expect(isBotUserAgent("Googlebot/2.1")).toBe(true);
    expect(isBotUserAgent("Render/1.0 health-check")).toBe(true);
    expect(isBotUserAgent("curl/8.4.0")).toBe(true);
    expect(isBotUserAgent("")).toBe(true);
    expect(isBotUserAgent("Mozilla/5.0 (Macintosh) Safari/605.1")).toBe(false);
  });

  it("wakes the market only for the app's own requests, not the page or its preloads", () => {
    const req = (headers: Record<string, string>) =>
      ({ get: (name: string) => headers[name.toLowerCase()] }) as unknown as Parameters<typeof wakesDemoMarket>[0];
    expect(wakesDemoMarket(req({ "x-nw-api-version": "7" }))).toBe(true);
    expect(wakesDemoMarket(req({ accept: "text/html" }))).toBe(false);
  });

  it("keeps only the referrer origin", () => {
    expect(referrerOrigin("https://www.linkedin.com/jobs/private-thread?id=42")).toBe(
      "https://www.linkedin.com"
    );
    expect(referrerOrigin(undefined)).toBeNull();
    expect(referrerOrigin("not a url")).toBeNull();
  });

  it("sanitizes the src tag", () => {
    expect(srcTagFromQuery({ src: "linkedin" })).toBe("linkedin");
    expect(srcTagFromQuery({ src: "cv<script>" })).toBe("cvscript");
    expect(srcTagFromQuery({})).toBeNull();
    expect(srcTagFromQuery({ src: 42 })).toBeNull();
  });

  it("accepts only plausible in-app routes from the beacon", () => {
    expect(normalizeUsagePagePath("/liabilities/cc/santander?x=1")).toBe("/liabilities/cc/santander");
    expect(normalizeUsagePagePath("/")).toBe("/");
    expect(normalizeUsagePagePath("//evil.example.com")).toBeNull();
    expect(normalizeUsagePagePath("https://evil.example.com")).toBeNull();
    expect(normalizeUsagePagePath(`/${"a".repeat(200)}`)).toBeNull();
    expect(normalizeUsagePagePath(42)).toBeNull();
  });
});

describe("recordDemoVisit", () => {
  it("keeps one row per (day, visitor) and counts repeat requests", () => {
    visit();
    visit();
    visit({ day: "2026-07-25" });

    const rows = demoAnalyticsDb()
      .prepare(`SELECT day, visitor, request_count FROM demo_visits ORDER BY day`)
      .all();
    expect(rows).toEqual([
      { day: DAY, visitor: "v1", request_count: 2 },
      { day: "2026-07-25", visitor: "v1", request_count: 1 },
    ]);
  });

  it("keeps the arrival's src/referrer rather than the latest request's", () => {
    visit({ src: "linkedin", referrer: "https://www.linkedin.com" });
    visit({ src: "cv", referrer: null });

    const row = demoAnalyticsDb()
      .prepare(`SELECT src, referrer FROM demo_visits WHERE day = ? AND visitor = 'v1'`)
      .get(DAY);
    expect(row).toEqual({ src: "linkedin", referrer: "https://www.linkedin.com" });
  });

  it("backfills src when the arrival request had none", () => {
    visit({ src: null });
    visit({ src: "homepage" });
    const row = demoAnalyticsDb()
      .prepare(`SELECT src FROM demo_visits WHERE day = ? AND visitor = 'v1'`)
      .get(DAY);
    expect(row).toEqual({ src: "homepage" });
  });
});

describe("clicks", () => {
  const at = new Date("2026-07-24T12:00:00.000Z");
  const stored = (visitor: string) =>
    demoAnalyticsDb().prepare(`SELECT route, section, control FROM demo_interactions WHERE visitor = ? ORDER BY id`).all(visitor);

  it("stores each click under its route pattern, the account a link opens left out", () => {
    recordDemoInteractions("clicker", [{ path: "/account/12", section: "strip", control: "link:/account/7" }], at);
    expect(stored("clicker")).toEqual([{ route: "/account/:id", section: "strip", control: "link:/account/:id" }]);
  });

  it("stops at the visitor's daily limit", () => {
    const click = { path: "/", section: "about", control: null };
    recordDemoInteractions("busy", new Array(DEMO_INTERACTIONS_PER_VISITOR_PER_DAY - 1).fill(click), at);
    recordDemoInteractions("busy", [click, click, click], at);
    expect(stored("busy")).toHaveLength(DEMO_INTERACTIONS_PER_VISITOR_PER_DAY);
  });

  it("refuses text where a name goes", () => {
    const event = (control: string) => ({ events: [{ path: "/", section: null, control }] });
    expect(demoInteractionsSchema.safeParse(event("range:1y")).success).toBe(true);
    expect(demoInteractionsSchema.safeParse(event("Paid $1,200 to Ana")).success).toBe(false);
  });
});
