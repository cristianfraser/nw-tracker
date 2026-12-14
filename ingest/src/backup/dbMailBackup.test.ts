import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { encryptSnapshot } from "./dbBackupArchive.js";
import {
  DB_BACKUP_MAX_SNAPSHOT_AGE_MS,
  DB_BACKUP_SNAPSHOT_HEADER,
  archiveFileName,
  backupSubject,
  buildBackupMessage,
  pickSnapshot,
  planBackupPruning,
  restoreCommands,
  snapshotOfSubject,
  statedArchiveSha256,
  type ArchiveFacts,
} from "./dbMailBackup.js";

const NOW = Date.UTC(2030, 4, 20, 22, 0, 0);
const HOUR = 3_600_000;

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

const FACTS: ArchiveFacts = {
  snapshotName: "20300520-003000-auto-daily.db",
  plainSha256: "a".repeat(64),
  plainBytes: 1000,
  archiveSha256: "b".repeat(64),
  archiveBytes: 200,
  pbkdf2Iterations: 1000,
};

describe("buildBackupMessage", () => {
  const archive = randomBytes(200);
  const message = buildBackupMessage({ address: "someone@example.com", facts: FACTS, archive, date: new Date(NOW), boundary: "B", messageId: "<m@example.com>" });

  it("is a CRLF multipart mail naming its snapshot, with the archive as a base64 attachment", () => {
    expect(message.split("\r\n")).toContain(`Subject: ${backupSubject(FACTS.snapshotName)}`);
    expect(message.split("\r\n")).toContain(`${DB_BACKUP_SNAPSHOT_HEADER}: ${FACTS.snapshotName}`);
    expect(message.replace(/\r\n/g, "")).not.toMatch(/\n/);
    const attachment = message.split(`filename="${archiveFileName(FACTS.snapshotName)}"`)[1];
    expect(attachment).toBeDefined();
    const b64Lines = (attachment ?? "").split("\r\n").filter((l) => /^[A-Za-z0-9+/=]+$/.test(l));
    expect(b64Lines.every((l) => l.length <= 76)).toBe(true);
    expect(Buffer.from(b64Lines.join(""), "base64").equals(archive)).toBe(true);
  });

  it("states the archive's hash, read back by statedArchiveSha256, and how to restore it", () => {
    expect(statedArchiveSha256(message)).toBe(FACTS.archiveSha256);
    for (const command of restoreCommands(FACTS)) expect(message).toContain(command);
  });

  it("refuses an archive that is not the one its facts describe", () => {
    expect(() => buildBackupMessage({ address: "someone@example.com", facts: FACTS, archive: randomBytes(10), date: new Date(NOW) })).toThrow(/facts say 200/);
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

describe("encryptSnapshot (real xz and openssl)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-db-backup-test-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("makes an archive the mail's own commands restore to the same bytes", async () => {
    const snapshot = path.join(dir, "20300520-003000-auto-daily.db");
    const plain = Buffer.concat([randomBytes(4096), Buffer.alloc(65_536, 7)]);
    fs.writeFileSync(snapshot, plain);
    const passphrase = "synthetic test passphrase";
    const { facts, archive } = await encryptSnapshot(snapshot, passphrase, { iterations: 1000 });
    expect(facts.plainSha256).toBe(createHash("sha256").update(plain).digest("hex"));
    expect(facts.archiveSha256).toBe(createHash("sha256").update(archive).digest("hex"));
    expect(archive.length).toBeLessThan(plain.length);

    const restoreDir = path.join(dir, "restore");
    fs.mkdirSync(restoreDir);
    fs.writeFileSync(path.join(restoreDir, archiveFileName(facts.snapshotName)), archive);
    const [decrypt, unxz] = restoreCommands(facts);
    execFileSync("/bin/sh", ["-c", `${decrypt} -pass stdin && ${unxz}`], { cwd: restoreDir, input: `${passphrase}\n` });
    expect(fs.readFileSync(path.join(restoreDir, facts.snapshotName)).equals(plain)).toBe(true);
  });

  it("refuses a passphrase with a line break", async () => {
    await expect(encryptSnapshot(path.join(dir, "missing.db"), "a\nb")).rejects.toThrow(/line break/);
  });
});
