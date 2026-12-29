/** What counts as published, read off git checkouts made here, whose remote is only named and never reached. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PublishedSource } from "./publishedSource.js";

const PUBLISHED = "https://github.com/cristianfraser/nw-tracker.git";
const LEDGER = "server/src/ledger.ts";
const UNLISTED = "(not in this version's list)";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zzmarker-published-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });

function write(dir: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

/** A checkout whose `<remote>/main` is its first commit. */
function checkout(name: string, url: string, remote = "origin"): string {
  const dir = path.join(root, name);
  write(dir, LEDGER, 'throw new Error("the statement does not add up");\n');
  write(dir, "server/migrations/1_a.sql", "CREATE TABLE ledger_lines (id INTEGER);\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", remote, url);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "published");
  git(dir, "update-ref", `refs/remotes/${remote}/main`, "HEAD");
  return dir;
}

// Each test makes several repositories, with a process per git command.
describe("what this checkout shares with the published repository", { timeout: 60_000 }, () => {
  it("is a file's published text, whatever git was told about the copy on disk", () => {
    const dir = checkout("edited", PUBLISHED);
    write(dir, LEDGER, 'throw new Error("the statement of Zz Marker is wrong");\n');
    git(dir, "update-index", "--assume-unchanged", LEDGER);
    const source = PublishedSource.read(dir);
    expect(source.messageSentence("the statement of Zz Marker is wrong")).toBe("message withheld");
    expect(source.messageSentence("the statement does not add up")).toBe("the statement does not add up");
  });

  it("leaves out what was only committed here: a file, a sentence and a table", () => {
    const dir = checkout("ahead", PUBLISHED);
    write(dir, "server/src/zzmarker.ts", 'throw new Error("the salary of Zz Marker is missing");\n');
    write(dir, "server/migrations/2_zz.sql", "CREATE TABLE zzmarker_lines (id INTEGER);\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "mine");
    const source = PublishedSource.read(dir);
    expect(source.fileName("server/src/zzmarker.ts")).toBe(UNLISTED);
    expect(source.messageSentence("the salary of Zz Marker is missing")).toBe("message withheld");
    expect(source.tableName("zzmarker_lines")).toBe(UNLISTED);
    expect(source.tableName("ledger_lines")).toBe("ledger_lines");
  });

  it("is the published repository's own main, under whatever name its remote has", () => {
    for (const [i, url] of [PUBLISHED, "git@github.com:cristianfraser/nw-tracker.git", "git@an-alias:cristianfraser/nw-tracker"].entries()) {
      const source = PublishedSource.read(checkout(`named-${i}`, url, "upstream"));
      expect(source.messageSentence("the statement does not add up"), url).toBe("the statement does not add up");
    }
    // A person's own copy, public or not: its main holds whatever they pushed there.
    for (const [i, url] of ["git@github.com:zzmarker/nw-tracker.git", "/Users/zzmarker/nw-tracker", "https://example.com/notcristianfraser/nw-tracker.git", "https://example.com/cristianfraser/nw-tracker.git"].entries()) {
      const dir = checkout(`own-${i}`, url);
      expect(() => PublishedSource.read(dir), url).toThrow();
    }
  });
});
