/**
 * Turn a database snapshot into the encrypted archive the backup mail carries, with standard tools
 * only, so it opens on any Mac without the repo: `xz -9e`, then `openssl enc -aes-256-cbc` with every
 * parameter stated (`-md sha256 -pbkdf2 -iter N -salt`: LibreSSL and OpenSSL default differently).
 * The passphrase goes to openssl on stdin, never on argv. Before the archive is handed back it is
 * opened again the way the mail says to (decrypt, unxz) and its sha256 must equal the snapshot's,
 * so a copy that would not restore never leaves.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { archiveFileName, type ArchiveFacts } from "./dbMailBackup.js";

export const DB_BACKUP_PBKDF2_ITERATIONS = 600_000;

function cipherArgs(iterations: number, mode: "encrypt" | "decrypt"): string[] {
  return ["enc", mode === "encrypt" ? "-e" : "-d", "-aes-256-cbc", "-md", "sha256", "-pbkdf2", "-iter", String(iterations), "-pass", "stdin"];
}

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Run a tool; resolves on exit 0, else throws with its stderr. `stdin` is written then closed; stdout goes to `stdout` or is dropped. */
function runTool(cmd: string, args: string[], opts: { stdin?: string; stdout?: fs.WriteStream } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => reject(new Error(`db backup: could not run ${cmd}: ${err.message}`)));
    const out = opts.stdout;
    const outDone: Promise<void> =
      out == null
        ? Promise.resolve()
        : new Promise((res, rej) => {
            out.on("finish", () => res());
            out.on("error", rej);
          });
    if (out) child.stdout.pipe(out);
    else child.stdout.resume();
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`db backup: ${cmd} exited ${code}: ${stderr.trim().slice(0, 500)}`));
        return;
      }
      outDone.then(resolve, reject);
    });
    child.stdin.end(opts.stdin ?? "");
  });
}

/** Decrypt and decompress the archive in one pipe and hash what comes out: the restore, proven. */
function sha256OfRestored(archive: string, passphrase: string, iterations: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const openssl = spawn("openssl", [...cipherArgs(iterations, "decrypt"), "-in", archive], { stdio: ["pipe", "pipe", "pipe"] });
    const xz = spawn("xz", ["-d", "-c"], { stdio: ["pipe", "pipe", "pipe"] });
    const hash = createHash("sha256");
    let stderr = "";
    let failed = false;
    const fail = (err: Error) => {
      if (failed) return;
      failed = true;
      openssl.kill();
      xz.kill();
      reject(err);
    };
    openssl.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    xz.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    openssl.on("error", (err) => fail(new Error(`db backup: could not run openssl: ${err.message}`)));
    xz.on("error", (err) => fail(new Error(`db backup: could not run xz: ${err.message}`)));
    openssl.stdout.pipe(xz.stdin);
    xz.stdout.on("data", (d: Buffer) => hash.update(d));
    let opensslCode: number | null = null;
    openssl.on("close", (code) => (opensslCode = code));
    xz.on("close", (code) => {
      if (failed) return;
      if (opensslCode !== 0 || code !== 0) {
        fail(new Error(`db backup: the archive does not restore (openssl ${opensslCode}, xz ${code}): ${stderr.trim().slice(0, 500)}`));
        return;
      }
      resolve(hash.digest("hex"));
    });
    openssl.stdin.end(`${passphrase}\n`);
  });
}

/**
 * The snapshot as the encrypted archive, proven to restore. The work files live in a temp folder
 * removed whatever happens.
 */
export async function encryptSnapshot(
  snapshotPath: string,
  passphrase: string,
  opts: { iterations?: number } = {}
): Promise<{ facts: ArchiveFacts; archive: Buffer }> {
  if (!passphrase || /[\r\n]/.test(passphrase)) throw new Error("db backup: the passphrase is empty or holds a line break");
  const iterations = opts.iterations ?? DB_BACKUP_PBKDF2_ITERATIONS;
  const snapshotName = path.basename(snapshotPath);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nw-db-backup-"));
  try {
    const plainBytes = fs.statSync(snapshotPath).size;
    const plainSha256 = await sha256OfFile(snapshotPath);
    const xzFile = path.join(work, `${snapshotName}.xz`);
    await runTool("xz", ["-9e", "-T1", "-c", snapshotPath], { stdout: fs.createWriteStream(xzFile) });
    const encFile = path.join(work, archiveFileName(snapshotName));
    await runTool("openssl", [...cipherArgs(iterations, "encrypt"), "-salt", "-in", xzFile, "-out", encFile], { stdin: `${passphrase}\n` });
    const restored = await sha256OfRestored(encFile, passphrase, iterations);
    if (restored !== plainSha256) throw new Error(`db backup: the archive restores to sha256 ${restored}, the snapshot is ${plainSha256}`);
    // The snapshot must not have changed while it was read (a snapshot is written once, then renamed).
    if (fs.statSync(snapshotPath).size !== plainBytes) throw new Error(`db backup: ${snapshotName} changed while it was archived`);
    const archive = fs.readFileSync(encFile);
    return {
      facts: {
        snapshotName,
        plainSha256,
        plainBytes,
        archiveSha256: createHash("sha256").update(archive).digest("hex"),
        archiveBytes: archive.length,
        pbkdf2Iterations: iterations,
      },
      archive,
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
