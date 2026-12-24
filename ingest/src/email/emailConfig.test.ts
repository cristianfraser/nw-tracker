import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMailInboxes } from "./emailConfig.js";

describe("loadMailInboxes", () => {
  let dir: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-config-"));
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const load = (config: unknown) => {
    fs.writeFileSync(path.join(dir, "email-fetch.json"), JSON.stringify(config));
    return loadMailInboxes();
  };
  const GMAIL = { address: "me@gmail.com", provider: "gmail", host: "imap.gmail.com", port: 993, keychain_service: "nw-tracker-gmail" };

  it("reads one Gmail address alone, or a list with each provider's server", () => {
    expect(load({ address: "me@gmail.com" })).toEqual([GMAIL]);
    expect(load({ inboxes: [{ address: "me@gmail.com" }, { address: "me@proton.me", provider: "proton", port: 1144 }] })).toEqual([
      GMAIL,
      { address: "me@proton.me", provider: "proton", host: "127.0.0.1", port: 1144, keychain_service: "nw-tracker-proton" },
    ]);
  });

  it("refuses an address listed twice, an empty list and a key it does not know", () => {
    expect(() => load({ inboxes: [{ address: "a@x.cl" }, { address: "A@x.cl" }] })).toThrow(/twice/);
    expect(() => load({ inboxes: [] })).toThrow();
    expect(() => load({ address: "a@x.cl", pasword: "x" })).toThrow();
  });
});
