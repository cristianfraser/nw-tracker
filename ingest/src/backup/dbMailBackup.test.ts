import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { configBundleFiles, openSealed, runTool, sealConfigBundle, sealFile } from "./dbBackupArchive.js";
import {
  DB_BACKUP_MAX_SNAPSHOT_AGE_MS,
  DB_BACKUP_SNAPSHOT_HEADER,
  archiveFileName,
  backupInbox,
  backupSubject,
  buildBackupMessage,
  pickSnapshot,
  planBackupPruning,
  restoreCommands,
  snapshotOfSubject,
  statedArchiveSha256s,
  type SealedFacts,
  type SealedPart,
} from "./dbMailBackup.js";

const NOW = Date.UTC(2030, 4, 20, 22, 0, 0);
const HOUR = 3_600_000;

describe("backupInbox", () => {
  const inbox = (address: string, provider: "gmail" | "proton") => ({ address, provider, keychain_service: "s", host: "h", port: 1 });

  it("is the first inbox, which must be Gmail", () => {
    expect(backupInbox([inbox("a@example.com", "gmail"), inbox("b@example.com", "proton")]).address).toBe("a@example.com");
    expect(() => backupInbox([inbox("b@example.com", "proton"), inbox("a@example.com", "gmail")])).toThrow(/list a Gmail inbox first/);
  });
});

describe("pickSnapshot", () => {
  it("takes the newest stamped snapshot of any label", () => {
    const picked = pickSnapshot(
      [
        { name: "20300520-003000-auto-daily.db", mtimeMs: NOW - 21 * HOUR },
        { name: "20300520-150000-before-deploy-abcd1234.db", mtimeMs: NOW - 7 * HOUR },
        { name: "notes.db", mtimeMs: NOW },
        { name: "20300519-003000-auto-daily.db", mtimeMs: NOW - 45 * HOUR },
      ],
      NOW
    );
    expect(picked.name).toBe("20300520-150000-before-deploy-abcd1234.db");
  });

  it("fails when there is none, or the newest is past the age limit", () => {
    expect(() => pickSnapshot([{ name: "notes.db", mtimeMs: NOW }], NOW)).toThrow(/no database snapshot/);
    expect(() => pickSnapshot([{ name: "20300518-003000-auto-daily.db", mtimeMs: NOW - DB_BACKUP_MAX_SNAPSHOT_AGE_MS - 1 }], NOW)).toThrow(/daily backup has stopped/);
  });
});

describe("subjects", () => {
  it("reads back the snapshot a subject names, and nothing from other mails", () => {
    const name = "20300520-003000-auto-daily.db";
    expect(snapshotOfSubject(backupSubject(name))).toBe(name);
    expect(snapshotOfSubject("nw-tracker database something else")).toBeNull();
    expect(snapshotOfSubject("Re: hello")).toBeNull();
    expect(snapshotOfSubject(undefined)).toBeNull();
  });
});

const SNAPSHOT = "20300520-003000-auto-daily.db";
const facts = (plainName: string, archiveBytes: number, shaChar: string): SealedFacts => ({
  plainName,
  plainSha256: "a".repeat(64),
  plainBytes: 1000,
  archiveSha256: shaChar.repeat(64),
  archiveBytes,
  pbkdf2Iterations: 1000,
});

describe("buildBackupMessage", () => {
  const parts: SealedPart[] = [
    { facts: facts(SNAPSHOT, 200, "b"), archive: randomBytes(200), what: "Database snapshot" },
    { facts: facts("config-20300520-003000-auto-daily.tar", 50, "c"), archive: randomBytes(50), what: "Config files" },
  ];
  const part = (i: number): SealedPart => {
    const p = parts[i];
    if (p == null) throw new Error(`no part ${i}`);
    return p;
  };
  const message = buildBackupMessage({ address: "someone@example.com", snapshotName: SNAPSHOT, parts, date: new Date(NOW), boundary: "B", messageId: "<m@example.com>" });

  it("is a CRLF multipart mail naming its snapshot, with each sealed file as a base64 attachment in order", () => {
    expect(message.split("\r\n")).toContain(`Subject: ${backupSubject(SNAPSHOT)}`);
    expect(message.split("\r\n")).toContain(`${DB_BACKUP_SNAPSHOT_HEADER}: ${SNAPSHOT}`);
    expect(message.replace(/\r\n/g, "")).not.toMatch(/\n/);
    const sections = message.split("\r\n--B");
    // Preamble, text, the two attachments, the closing `--`.
    expect(sections).toHaveLength(5);
    for (const [i, part] of parts.entries()) {
      const section = sections[i + 2] ?? "";
      expect(section).toContain(`filename="${archiveFileName(part.facts.plainName)}"`);
      const b64Lines = section.split("\r\n").filter((l) => /^[A-Za-z0-9+/=]+$/.test(l));
      expect(b64Lines.every((l) => l.length <= 76)).toBe(true);
      expect(Buffer.from(b64Lines.join(""), "base64").equals(part.archive)).toBe(true);
    }
  });

  it("states each attachment's hash in order, read back by statedArchiveSha256s, and how to restore it", () => {
    expect(statedArchiveSha256s(message)).toEqual(parts.map((p) => p.facts.archiveSha256));
    for (const part of parts) for (const command of restoreCommands(part.facts)) expect(message).toContain(command);
    expect(restoreCommands(part(1).facts).at(-1)).toMatch(/^tar -xf /);
  });

  it("refuses a sealed file that is not the one its facts describe", () => {
    const wrong = [{ ...part(0), archive: randomBytes(10) }];
    expect(() => buildBackupMessage({ address: "someone@example.com", snapshotName: SNAPSHOT, parts: wrong, date: new Date(NOW) })).toThrow(/facts say 200/);
  });
});

describe("planBackupPruning", () => {
  it("keeps one copy per day for 30 days and one per month before, and drops a second copy of one snapshot", () => {
    const stored = [
      { uid: 1, snapshotName: "20300101-003000-auto-daily.db" },
      { uid: 2, snapshotName: "20300115-003000-auto-daily.db" },
      { uid: 3, snapshotName: "20300519-003000-auto-daily.db" },
      { uid: 4, snapshotName: "20300520-003000-auto-daily.db" },
      { uid: 5, snapshotName: "20300520-150000-before-deploy-abcd1234.db" },
      { uid: 6, snapshotName: "20300520-150000-before-deploy-abcd1234.db" },
    ];
    const plan = planBackupPruning(stored, "2030-05-20");
    expect(plan.keep.map((k) => k.uid)).toEqual([2, 3, 5]);
    expect(plan.trash.map((t) => t.uid).sort()).toEqual([1, 4, 6]);
  });
});

describe("sealing (real xz, openssl and tar)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-db-backup-test-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const passphrase = "synthetic test passphrase";

  /** Restore an attachment the way the mail says, in a folder of its own; returns the folder. */
  function restore(name: string, sealed: { facts: SealedFacts; archive: Buffer }): string {
    const restoreDir = fs.mkdtempSync(path.join(dir, `restore-${name}-`));
    fs.writeFileSync(path.join(restoreDir, archiveFileName(sealed.facts.plainName)), sealed.archive);
    const [decrypt, ...rest] = restoreCommands(sealed.facts);
    const commands = [`${decrypt} -pass stdin`, ...rest.filter((c) => !c.startsWith("shasum"))];
    execFileSync("/bin/sh", ["-c", commands.join(" && ")], { cwd: restoreDir, input: `${passphrase}\n` });
    return restoreDir;
  }

  it("seals a snapshot the mail's own commands restore to the same bytes", async () => {
    const snapshot = path.join(dir, SNAPSHOT);
    const plain = Buffer.concat([randomBytes(4096), Buffer.alloc(65_536, 7)]);
    fs.writeFileSync(snapshot, plain);
    const sealed = await sealFile(snapshot, passphrase, { iterations: 1000 });
    expect(sealed.facts.plainSha256).toBe(createHash("sha256").update(plain).digest("hex"));
    expect(sealed.facts.archiveSha256).toBe(createHash("sha256").update(sealed.archive).digest("hex"));
    expect(sealed.archive.length).toBeLessThan(plain.length);
    expect(fs.readFileSync(path.join(restore("db", sealed), SNAPSHOT)).equals(plain)).toBe(true);
  });

  it("bundles .env, PARSERS.md, cfraser's top-level json and md files and the goal map, and unpacks them as they were", async () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, "cfraser", "inbox"), { recursive: true });
    fs.mkdirSync(path.join(repo, "server", "data"), { recursive: true });
    const files: Record<string, string> = {
      ".env": "SYNTHETIC_KEY=1\n",
      "PARSERS.md": "# notes\n",
      "cfraser/a-config.json": "{\"a\":1}\n",
      "cfraser/notes.md": "notes\n",
      "server/data/fintual-goal-map.json": "{\"byGoalId\":{}}\n",
    };
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(repo, rel), body);
    fs.writeFileSync(path.join(repo, "cfraser", ".state.json"), "{}");
    fs.writeFileSync(path.join(repo, "cfraser", "inbox", "doc.json"), "{}");
    fs.writeFileSync(path.join(repo, "cfraser", "statement.pdf"), "pdf");
    expect(configBundleFiles(repo)).toEqual([".env", "PARSERS.md", "cfraser/a-config.json", "cfraser/notes.md", "server/data/fintual-goal-map.json"]);

    const sealed = await sealConfigBundle(repo, SNAPSHOT, passphrase, { iterations: 1000 });
    expect(sealed.facts.plainName).toBe("config-20300520-003000-auto-daily.tar");
    const out = restore("config", sealed);
    for (const [rel, body] of Object.entries(files)) expect(fs.readFileSync(path.join(out, rel), "utf8")).toBe(body);
    expect(fs.existsSync(path.join(out, "cfraser", ".state.json"))).toBe(false);
  });

  it("refuses a bundle without .env or PARSERS.md, and a passphrase with a line break", async () => {
    const bare = path.join(dir, "bare");
    fs.mkdirSync(path.join(bare, "cfraser"), { recursive: true });
    fs.writeFileSync(path.join(bare, "PARSERS.md"), "x");
    expect(() => configBundleFiles(bare)).toThrow(/\.env is missing/);
    await expect(sealFile(path.join(dir, "missing.db"), "a\nb")).rejects.toThrow(/line break/);
  });
});

describe("a tool that exits before reading what it is sent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-db-backup-tools-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Past any pipe's buffer, so the write always finds the reader gone.
  const unread = "x".repeat(8 * 1024 * 1024);
  afterEach(() => vi.restoreAllMocks());
  /** Every write of `text` to a tool fails with `code`, whatever the tool does; returns how many did. */
  const failWritesOf = (text: string, code: string): (() => number) => {
    const write = Socket.prototype._write;
    let failed = 0;
    vi.spyOn(Socket.prototype, "_write").mockImplementation(function (this: Socket, chunk: unknown, encoding, done) {
      if (String(chunk) !== text) return write.call(this, chunk, encoding, done);
      failed += 1;
      done(Object.assign(new Error(`write ${code}`), { code }));
    });
    return () => failed;
  };

  it("settles by its exit code instead of dying on the broken pipe", async () => {
    await expect(runTool("true", [], { stdin: unread })).resolves.toBeUndefined();
    await expect(runTool("false", [], { stdin: unread })).rejects.toThrow(/false exited 1/);
  });

  it.each(["EPIPE", "ENOTCONN", "ECONNRESET"])("settles by its exit code when the write to it fails with %s", async (code) => {
    const failed = failWritesOf("synthetic input", code);
    await expect(runTool("false", [], { stdin: "synthetic input" })).rejects.toThrow(/false exited 1/);
    await expect(runTool("true", [], { stdin: "synthetic input" })).resolves.toBeUndefined();
    expect(failed()).toBe(2);
  });

  it("fails on any other error of that write", async () => {
    failWritesOf("synthetic input", "EIO");
    await expect(runTool("true", [], { stdin: "synthetic input" })).rejects.toThrow(/write EIO/);
  });

  it("fails when its output cannot be written", async () => {
    const stdout = fs.createWriteStream(path.join(dir, "no-such-folder", "out"));
    await expect(runTool("yes", [], { stdout })).rejects.toThrow(/could not write what yes prints/);
  });

  it("refuses an archive when the unpacking stops early and still says it went well", async () => {
    const file = path.join(dir, "unread.db");
    fs.writeFileSync(file, randomBytes(2 * 1024 * 1024));
    const bin = fs.mkdtempSync(path.join(dir, "bin-"));
    const real = execFileSync("which", ["xz"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(bin, "xz"), `#!/bin/sh\n[ "$1" = -d ] && exit 0\nexec "${real}" "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      await expect(sealFile(file, "synthetic", { iterations: 1000 })).rejects.toThrow(/restores to sha256/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails a sealed file that is none", async () => {
    await expect(openSealed(Buffer.alloc(1024, 1), "synthetic", 1000)).rejects.toThrow(/does not restore/);
  });
});
