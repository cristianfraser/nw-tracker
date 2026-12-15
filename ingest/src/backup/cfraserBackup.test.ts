import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  cfraserArchiveName,
  cfraserBackupFiles,
  changeSetDigest,
  changesSince,
  hashFiles,
  parseCfraserArchiveName,
  planCfraserPruning,
  planCfraserRun,
  type CfraserManifest,
  type StoredCopy,
} from "./cfraserBackup.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-cfraser-backup-test-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(root: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function copy(plainName: string, extra: Partial<StoredCopy> = {}): StoredCopy {
  return { id: plainName, plainName, verified: true, manifestId: `${plainName}-m`, manifestIterations: 1000, digest: null, base: null, ...extra };
}

describe("cfraserBackupFiles", () => {
  it("keeps documents, readings and hidden state, and leaves profiles, traces, captures, diagnostics, the mail cache and logs home", () => {
    const repo = path.join(dir, "files");
    for (const rel of [
      "cfraser/cc-cards.json",
      "cfraser/.scraper-documents.json",
      "cfraser/credit-card-statements/1111/clp/statement.pdf",
      "cfraser/grocery-receipts/staged/a/ocr.txt",
      "cfraser/.browser-profile-bank/Default/Cookies",
      "cfraser/.lider-browser-profile/x",
      "cfraser/santander-traces/s/summary.json",
      "cfraser/afc-captures/c.json",
      "cfraser/scraper-diagnostics/d.png",
      "cfraser/mail-cache/m.json",
      "cfraser/server.log",
      "cfraser/email-run.log.1",
      "cfraser/sub/notes-traces/kept.json",
    ]) {
      write(repo, rel, "x");
    }
    expect(cfraserBackupFiles(repo)).toEqual([
      "cfraser/.scraper-documents.json",
      "cfraser/cc-cards.json",
      "cfraser/credit-card-statements/1111/clp/statement.pdf",
      "cfraser/grocery-receipts/staged/a/ocr.txt",
      "cfraser/sub/notes-traces/kept.json",
    ]);
  });
});

describe("names", () => {
  it("start with the stamp and read back", () => {
    expect(cfraserArchiveName("20301201-220000", "full")).toBe("20301201-220000-cfraser-full.tar");
    expect(parseCfraserArchiveName("20301201-220000-cfraser-changes.tar")).toEqual({ stamp: "20301201-220000", kind: "changes" });
    expect(parseCfraserArchiveName("20301201-220000-auto-daily.db")).toBeNull();
    expect(() => cfraserArchiveName("2030-12-01", "full")).toThrow(/stamp/);
  });
});

describe("planCfraserRun", () => {
  it("sends a full when none checked or the newest is a week old, else a change set on the newest full", () => {
    expect(planCfraserRun([], "20301210-220000")).toEqual({ kind: "full" });
    expect(planCfraserRun([copy("20301209-220000-cfraser-full.tar", { verified: false })], "20301210-220000")).toEqual({ kind: "full" });
    const older = copy("20301201-220000-cfraser-full.tar");
    const newer = copy("20301205-220000-cfraser-full.tar");
    expect(planCfraserRun([older, newer], "20301210-220000")).toEqual({ kind: "changes", base: newer });
    expect(planCfraserRun([older, newer], "20301212-220000")).toEqual({ kind: "full" });
  });
});

describe("changesSince and its digest", () => {
  const base: CfraserManifest = {
    schema: 1,
    kind: "full",
    name: "20301201-220000-cfraser-full.tar",
    base: null,
    files: [
      { path: "cfraser/a.json", sha256: "a".repeat(64), bytes: 1 },
      { path: "cfraser/b.json", sha256: "b".repeat(64), bytes: 1 },
      { path: "cfraser/gone.json", sha256: "c".repeat(64), bytes: 1 },
    ],
    deleted: [],
  };
  it("lists new and changed files by hash, and the full's files that are gone", () => {
    const current = [
      { path: "cfraser/a.json", sha256: "a".repeat(64), bytes: 1 },
      { path: "cfraser/b.json", sha256: "d".repeat(64), bytes: 2 },
      { path: "cfraser/new.json", sha256: "e".repeat(64), bytes: 1 },
    ];
    const { files, deleted } = changesSince(base, current);
    expect(files.map((f) => f.path)).toEqual(["cfraser/b.json", "cfraser/new.json"]);
    expect(deleted).toEqual(["cfraser/gone.json"]);
    expect(changeSetDigest(files, deleted)).toBe(changeSetDigest([...files].reverse(), deleted));
    expect(changeSetDigest(files, deleted)).not.toBe(changeSetDigest(files, []));
  });
  it("refuses a change set as a base", () => {
    expect(() => changesSince({ ...base, kind: "changes" }, [])).toThrow(/full copy/);
  });
});

describe("planCfraserPruning", () => {
  it("keeps fulls by the snapshot rule, only the newest change set on the newest full, and trashes what never checked", () => {
    const stored = [
      copy("20300101-220000-cfraser-full.tar"),
      copy("20300102-220000-cfraser-full.tar"),
      copy("20301201-220000-cfraser-full.tar"),
      copy("20301205-220000-cfraser-full.tar"),
      copy("20301202-220000-cfraser-changes.tar", { base: "20301201-220000-cfraser-full.tar" }),
      copy("20301206-220000-cfraser-changes.tar", { base: "20301205-220000-cfraser-full.tar" }),
      copy("20301207-220000-cfraser-changes.tar", { base: "20301205-220000-cfraser-full.tar" }),
      copy("20301208-220000-cfraser-changes.tar", { base: "20301205-220000-cfraser-full.tar", verified: false }),
    ];
    const plan = planCfraserPruning(stored, "2030-12-08");
    expect(plan.keep.map((c) => c.plainName)).toEqual([
      "20300102-220000-cfraser-full.tar",
      "20301201-220000-cfraser-full.tar",
      "20301205-220000-cfraser-full.tar",
      "20301207-220000-cfraser-changes.tar",
    ]);
    expect(plan.trash.map((c) => c.plainName)).toEqual([
      "20300101-220000-cfraser-full.tar",
      "20301202-220000-cfraser-changes.tar",
      "20301206-220000-cfraser-changes.tar",
      "20301208-220000-cfraser-changes.tar",
    ]);
  });
});

describe("restore from a full and a change set (real tar)", () => {
  it("unpacks the full, then the change set, deletes what it lists, and gets today's tree", async () => {
    const repo = path.join(dir, "restore-src");
    write(repo, "cfraser/a.json", "one");
    write(repo, "cfraser/docs/b.pdf", "two");
    write(repo, "cfraser/docs/gone.pdf", "three");
    write(repo, "cfraser/pdfs copy/Liquidación noviembre.pdf", "five");
    const tar = (name: string, rels: readonly string[]): string => {
      const out = path.join(dir, name);
      const list = path.join(dir, `${name}.list`);
      fs.writeFileSync(list, rels.map((r) => `${r}\n`).join(""));
      execFileSync("tar", ["--no-mac-metadata", "-cf", out, "-C", repo, "-T", list]);
      return out;
    };
    const fullFiles = await hashFiles(repo, cfraserBackupFiles(repo));
    const full: CfraserManifest = { schema: 1, kind: "full", name: "f.tar", base: null, files: fullFiles, deleted: [] };
    const fullTar = tar("f.tar", fullFiles.map((f) => f.path));

    write(repo, "cfraser/docs/b.pdf", "two, edited");
    write(repo, "cfraser/docs/new.pdf", "four");
    write(repo, "cfraser/pdfs copy/Liquidación noviembre.pdf", "five, edited");
    fs.rmSync(path.join(repo, "cfraser/docs/gone.pdf"));
    const { files, deleted } = changesSince(full, await hashFiles(repo, cfraserBackupFiles(repo)));
    const changesTar = tar("c.tar", files.map((f) => f.path));

    const out = path.join(dir, "restore-out");
    fs.mkdirSync(out);
    execFileSync("tar", ["-xf", fullTar, "-C", out]);
    execFileSync("tar", ["-xf", changesTar, "-C", out]);
    for (const rel of deleted) fs.rmSync(path.join(out, rel));
    // tar hands an accented name back decomposed (NFD); macOS opens it under either form, so the
    // trees are compared by normalized name.
    const nfc = (rels: string[]) => rels.map((r) => r.normalize("NFC"));
    expect(nfc(cfraserBackupFiles(out))).toEqual(nfc(cfraserBackupFiles(repo)));
    for (const rel of cfraserBackupFiles(repo)) expect(fs.readFileSync(path.join(out, rel), "utf8")).toBe(fs.readFileSync(path.join(repo, rel), "utf8"));
  });
});
