import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sessionVerdict, sweepStaleRetryProfiles } from "./run.js";

const PRIVATE = "https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/private/saldos/main/movimientos";
const PUBLIC = "https://banco.santander.cl/";

describe("sessionVerdict", () => {
  it("a private route that held still is logged in", () => {
    expect(sessionVerdict(PRIVATE, PRIVATE)).toBe("logged_in");
  });

  it("the public site that held still is logged out", () => {
    expect(sessionVerdict(PUBLIC, PUBLIC)).toBe("logged_out");
  });

  it("a URL that changed between the reads is a navigation in flight — no verdict", () => {
    // The inactivity logout: the first read still says private, the second the public site.
    expect(sessionVerdict(PRIVATE, PUBLIC)).toBe("moving");
    expect(sessionVerdict(PUBLIC, PRIVATE)).toBe("moving");
  });
});

describe("sweepStaleRetryProfiles", () => {
  it("removes only retry profiles untouched for an hour", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-test-"));
    try {
      const now = Date.now();
      const old = path.join(tmp, "nw-santander-retry-old");
      const fresh = path.join(tmp, "nw-santander-retry-fresh");
      const other = path.join(tmp, "unrelated-old");
      for (const dir of [old, fresh, other]) fs.mkdirSync(dir);
      const twoHoursAgo = new Date(now - 2 * 60 * 60_000);
      fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
      fs.utimesSync(other, twoHoursAgo, twoHoursAgo);
      expect(sweepStaleRetryProfiles(tmp, now)).toEqual([old]);
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(fs.existsSync(other)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
