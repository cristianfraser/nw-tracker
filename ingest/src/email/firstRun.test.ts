import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BROKER_MAIL_STEP, MAIL_FULL_HISTORY_DAYS, mailReadWindowDays, mailStepCompleted, markMailStepCompleted, settleMailFirstRunState, STEPS_BEFORE_THE_MARKS } from "./firstRun.js";
import { MAIL_DOCUMENT_SOURCES } from "./mailSources.js";

describe("the first-run rule of the mail readers", () => {
  let dir: string;
  const previous = process.env.CFRASER_CSV_DIR;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-first-run-"));
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  });

  const INBOXES = ["a@x.cl", "b@x.cl"];

  it("reads a window named by hand, else the full history until the step completed, else the normal window", () => {
    expect(mailReadWindowDays({ explicitDays: 3, neverCompleted: true, normalDays: 45 })).toBe(3);
    expect(mailReadWindowDays({ neverCompleted: true, normalDays: 45 })).toBe(MAIL_FULL_HISTORY_DAYS);
    expect(mailReadWindowDays({ neverCompleted: true, fullHistoryDays: 30, normalDays: 45 })).toBe(30);
    expect(mailReadWindowDays({ neverCompleted: false, fullHistoryDays: 30, normalDays: 45 })).toBe(45);
  });

  it("holds no step completed on a new installation, until its own read marks it, inbox by inbox", () => {
    expect(mailStepCompleted("santander-docs", "a@x.cl", INBOXES)).toBe(false);
    settleMailFirstRunState(INBOXES);
    expect(mailStepCompleted("santander-docs", "a@x.cl", INBOXES)).toBe(false);
    markMailStepCompleted("santander-docs", "a@x.cl");
    expect(mailStepCompleted("santander-docs", "a@x.cl", INBOXES)).toBe(true);
    expect(mailStepCompleted("santander-docs", "b@x.cl", INBOXES)).toBe(false);
    expect(mailStepCompleted("lider-boletas", "a@x.cl", INBOXES)).toBe(false);
  });

  it("does not adopt a ledger written after the question was settled", () => {
    settleMailFirstRunState(INBOXES);
    fs.writeFileSync(path.join(dir, ".scraper-documents.json"), "{}");
    settleMailFirstRunState(INBOXES);
    expect(mailStepCompleted("lider-boletas", "a@x.cl", INBOXES)).toBe(false);
  });

  it.each([".scraper-documents.json", ".broker-email-state.json"])("marks every earlier reader completed on an installation that already has %s", (file) => {
    fs.writeFileSync(path.join(dir, file), "{}");
    // Before anything is written (a dry run), the answer is already the one the settling writes.
    expect(mailStepCompleted("santander-docs", "a@x.cl", INBOXES)).toBe(true);
    expect(mailStepCompleted("santander-docs", "new@x.cl", INBOXES)).toBe(false);
    expect(mailStepCompleted("a-later-source", "a@x.cl", INBOXES)).toBe(false);
    settleMailFirstRunState(INBOXES);
    for (const step of STEPS_BEFORE_THE_MARKS) for (const inbox of INBOXES) expect(mailStepCompleted(step, inbox, INBOXES)).toBe(true);
    // A source or an inbox added afterwards was never read: it has no mark.
    expect(mailStepCompleted("a-later-source", "a@x.cl", INBOXES)).toBe(false);
    expect(mailStepCompleted("santander-docs", "new@x.cl", [...INBOXES, "new@x.cl"])).toBe(false);
  });

  it("never shows the marks folder half written: a settling that fails leaves none", () => {
    fs.writeFileSync(path.join(dir, ".scraper-documents.json"), "{}");
    const write = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw new Error("killed");
    });
    expect(() => settleMailFirstRunState(INBOXES)).toThrow("killed");
    write.mockRestore();
    expect(fs.existsSync(path.join(dir, "mail-cursor", "completed"))).toBe(false);
    settleMailFirstRunState(INBOXES);
    for (const step of STEPS_BEFORE_THE_MARKS) expect(mailStepCompleted(step, "a@x.cl", INBOXES)).toBe(true);
  });

  it("lists every reader without a cursor but the ones added after the marks, which read their history once", () => {
    const ADDED_AFTER = ["fintual-certificado"];
    expect([...STEPS_BEFORE_THE_MARKS, ...ADDED_AFTER].sort()).toEqual([...Object.keys(MAIL_DOCUMENT_SOURCES), BROKER_MAIL_STEP].sort());
  });
});
