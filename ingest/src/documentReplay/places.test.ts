import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { assertCaptureFolder, assertOutFolder, isInside, summaryName } from "./places.js";

let root: string;
const at = (...parts: string[]) => path.join(root, ...parts);
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-places-test-"));
  for (const dir of ["app/server/data", "app/ingest", "app/cfraser", "app/docs", "capture", "out"]) fs.mkdirSync(at(dir), { recursive: true });
  for (const workspace of ["server", "ingest"]) fs.writeFileSync(at("app", workspace, "package.json"), "{}");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("takes a folder of its own for the summaries, also one that does not exist yet", () => {
  assertOutFolder(at("out"), at("capture"));
  assertOutFolder(at("new", "deeper"), at("capture"));
  assertOutFolder(at("app", "docs"), at("capture"));
});

it("refuses an installation's folders, a link to one, the capture and a folder with a database", () => {
  fs.symlinkSync(at("app", "server", "data"), at("link"));
  for (const out of [at("app", "server", "data"), at("app", "server", "data", "new"), at("app", "cfraser", "x"), at("link", "x")]) {
    expect(() => assertOutFolder(out)).toThrow(/an installation's own folder/);
  }
  expect(() => assertOutFolder(at("capture", "x"), at("capture"))).toThrow(/inside the capture/);
  fs.writeFileSync(at("out", "any.db-wal"), "");
  expect(() => assertOutFolder(at("out"))).toThrow(/holds a database/);
});

it("takes a copy as the capture, never an installation's cfraser/", () => {
  assertCaptureFolder(at("capture"));
  expect(() => assertCaptureFolder(at("app", "cfraser"))).toThrow(/give a copy/);
  expect(() => assertCaptureFolder(at("nothing"))).toThrow(/no folder/);
});

it("tells a folder's inside from a sibling that starts alike", () => {
  expect([isInside(at("out"), at("out")), isInside(at("out", "a"), at("out")), isInside(at("out2"), at("out")), isInside(root, at("out"))]).toEqual([true, true, false, false]);
});

it("takes a name for the summary, never a path", () => {
  expect([summaryName(undefined), summaryName("gaps-7.a")]).toEqual(["replay", "gaps-7.a"]);
  for (const name of ["", "../x", "a/b", ".hidden"]) expect(() => summaryName(name)).toThrow(/--name/);
});
