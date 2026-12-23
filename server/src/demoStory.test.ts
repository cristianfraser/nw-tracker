import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { demoRegenerationReason, demoStoryFingerprint, servedDemoStoryOf } from "./demoStory.js";

describe("demoRegenerationReason", () => {
  const live = { id: "a", fingerprint: "f1", generated_on: "2026-12-21", last_migration: "470_x.sql" };
  const base = { live, fingerprint: "f1", knownMigrations: new Set(["468_y.sql", "470_x.sql"]), marketThrough: "2026-12-20", requested: false };

  it("keeps the live database only when nothing speaks against it", () => {
    expect(demoRegenerationReason(base)).toBeNull();
    expect(demoRegenerationReason({ ...base, live: null })).toMatch(/states no database/);
    expect(demoRegenerationReason({ ...base, fingerprint: "f2" })).toMatch(/code changed/);
    expect(demoRegenerationReason({ ...base, knownMigrations: new Set(["468_y.sql"]) })).toMatch(/ahead of this code/);
    expect(demoRegenerationReason({ ...base, marketThrough: "2026-12-21" })).toMatch(/published through 2026-12-21/);
    expect(demoRegenerationReason({ ...base, requested: true })).toMatch(/asked for/);
  });
});

describe("servedDemoStoryOf", () => {
  it("reads a health answer without a story as none, and refuses a malformed one", () => {
    expect(servedDemoStoryOf(`{"ok":true,"version":{"sha":"x"}}`)).toBeNull();
    expect(() => servedDemoStoryOf(`{"ok":true,"demo_story":{"id":"a"}}`)).toThrow(/fingerprint/);
    expect(() => servedDemoStoryOf(`<html>`)).toThrow(/not valid JSON/);
  });
});

describe("demoStoryFingerprint", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-story-"));
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.mkdirSync(path.join(dir, "src", "demoData", "triage"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts", "generate-demo-data.ts"), "1");
    fs.writeFileSync(path.join(dir, "src", "demoData", "person.ts"), "1");
    fs.writeFileSync(path.join(dir, "src", "demoData", "triage", "answer.json"), "1");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("moves with the generator's sources, its data and the schema baseline, not with tests or compiled twins", () => {
    const before = demoStoryFingerprint(dir, "468_y.sql");
    fs.writeFileSync(path.join(dir, "src", "demoData", "person.test.ts"), "1");
    fs.writeFileSync(path.join(dir, "src", "demoData", "person.js"), "1");
    expect(demoStoryFingerprint(dir, "468_y.sql")).toBe(before);
    expect(demoStoryFingerprint(dir, "500_z.sql")).not.toBe(before);
    fs.writeFileSync(path.join(dir, "src", "demoData", "triage", "answer.json"), "2");
    expect(demoStoryFingerprint(dir, "468_y.sql")).not.toBe(before);
  });
});
