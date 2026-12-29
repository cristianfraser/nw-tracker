/**
 * Turn a database snapshot into the encrypted archive the backup mail carries, with standard tools
 * only, so it opens on any Mac without the repo: `xz -6 -T0`, then `openssl enc -aes-256-cbc` with every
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
import { archiveFileName, configBundleName, type SealedFacts } from "./dbMailBackup.js";

export const DB_BACKUP_PBKDF2_ITERATIONS = 600_000;

/**
 * xz's level and threads for every sealed file. `-6` (24 MiB blocks) lets `-T0` compress a 100 MB
 * snapshot on every core; `-9e` (one 192 MiB block, ~674 MiB of memory) took 3-5 minutes on the
 * home server for a few percent smaller archive. `xz -d` opens any level, so the restore is the same.
 */
const SEAL_XZ_ARGS: readonly string[] = ["-6", "-T0"];

function cipherArgs(iterations: number, mode: "encrypt" | "decrypt"): string[] {
  return ["enc", mode === "encrypt" ? "-e" : "-d", "-aes-256-cbc", "-md", "sha256", "-pbkdf2", "-iter", String(iterations), "-pass", "stdin"];
}

async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** What a write to a tool that already exited fails with: macOS answers any of them, by how far the pipe's teardown got. */
const READER_GONE_CODES: ReadonlySet<string | undefined> = new Set(["EPIPE", "ENOTCONN", "ECONNRESET"]);

/**
 * A tool may exit before what is piped to it is written, and an unheard error on that stream would take
 * the process down. The tool's exit code says how it went, so only those errors are let go.
 */
function ignoreBrokenPipe(stream: NodeJS.WritableStream, reject: (err: Error) => void): void {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (!READER_GONE_CODES.has(err.code)) reject(err);
  });
}

/** Run a tool: resolves on exit 0, else throws with its stderr. `stdin` is written then closed (without it the tool gets none); stdout goes to `stdout` or is dropped. */
export function runTool(cmd: string, args: string[], opts: { stdin?: string; stdout?: fs.WriteStream } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => reject(new Error(`db backup: could not run ${cmd}: ${err.message}`)));
    const out = opts.stdout;
    if (out) {
      // A full disk: nobody reads the tool any more, so it would wait for ever on its own output.
      out.on("error", (err) => {
        child.kill();
        reject(new Error(`db backup: could not write what ${cmd} prints: ${err.message}`));
      });
      child.stdout!.pipe(out);
    } else child.stdout!.resume();
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`db backup: ${cmd} exited ${code}: ${stderr.trim().slice(0, 500)}`));
        return;
      }
      if (out && !out.writableFinished) out.on("finish", () => resolve());
      else resolve();
    });
    if (child.stdin) {
      ignoreBrokenPipe(child.stdin, reject);
      child.stdin.end(opts.stdin);
    }
  });
}

/** Decrypt and decompress the archive in one pipe and hash what comes out: the restore, proven. */
async function sha256OfRestored(archive: string, passphrase: string, iterations: number): Promise<string> {
  const hash = createHash("sha256");
  await restorePipe(archive, passphrase, iterations, (d) => hash.update(d));
  return hash.digest("hex");
}

/** A sealed file's plain bytes (openssl, then xz): for small files, a manifest. */
export async function openSealed(archive: Buffer, passphrase: string, iterations: number): Promise<Buffer> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nw-open-sealed-"));
  try {
    const file = path.join(work, "sealed.enc");
    fs.writeFileSync(file, archive);
    const chunks: Buffer[] = [];
    await restorePipe(file, passphrase, iterations, (d) => chunks.push(d));
    return Buffer.concat(chunks);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** openssl -d | xz -d -c over a sealed file, each output chunk to `onData`; throws if either fails. */
function restorePipe(archive: string, passphrase: string, iterations: number, onData: (d: Buffer) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const openssl = spawn("openssl", [...cipherArgs(iterations, "decrypt"), "-in", archive], { stdio: ["pipe", "pipe", "pipe"] });
    const xz = spawn("xz", ["-d", "-c"], { stdio: ["pipe", "pipe", "pipe"] });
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
    ignoreBrokenPipe(xz.stdin, fail);
    openssl.stdout.pipe(xz.stdin);
    xz.stdout.on("data", onData);
    const closed = (child: typeof openssl) => new Promise<number | null>((done) => child.on("close", done));
    // Either may close first: the verdict waits for both.
    void Promise.all([closed(openssl), closed(xz)]).then(([opensslCode, xzCode]) => {
      if (failed) return;
      if (opensslCode !== 0 || xzCode !== 0) {
        fail(new Error(`db backup: the archive does not restore (openssl ${opensslCode}, xz ${xzCode}): ${stderr.trim().slice(0, 500)}`));
        return;
      }
      resolve();
    });
    // An xz that ended reads no more, whatever its exit code, and openssl would wait for ever on the full
    // pipe: the rest is read and dropped. Not killed, since one that is just ending would then count as failed.
    xz.on("close", () => {
      openssl.stdout.unpipe(xz.stdin);
      openssl.stdout.resume();
    });
    ignoreBrokenPipe(openssl.stdin, fail);
    openssl.stdin.end(`${passphrase}\n`);
  });
}

/**
 * A file as its sealed attachment (xz, then openssl), proven to restore to the same bytes. The
 * work files live in a temp folder removed whatever happens.
 */
export async function sealFile(
  plainPath: string,
  passphrase: string,
  opts: { iterations?: number } = {}
): Promise<{ facts: SealedFacts; archive: Buffer }> {
  if (!passphrase || /[\r\n]/.test(passphrase)) throw new Error("db backup: the passphrase is empty or holds a line break");
  const iterations = opts.iterations ?? DB_BACKUP_PBKDF2_ITERATIONS;
  const plainName = path.basename(plainPath);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nw-db-backup-"));
  try {
    const plainBytes = fs.statSync(plainPath).size;
    const plainSha256 = await sha256OfFile(plainPath);
    const xzFile = path.join(work, `${plainName}.xz`);
    await runTool("xz", [...SEAL_XZ_ARGS, "-c", plainPath], { stdout: fs.createWriteStream(xzFile) });
    const encFile = path.join(work, archiveFileName(plainName));
    await runTool("openssl", [...cipherArgs(iterations, "encrypt"), "-salt", "-in", xzFile, "-out", encFile], { stdin: `${passphrase}\n` });
    const restored = await sha256OfRestored(encFile, passphrase, iterations);
    if (restored !== plainSha256) throw new Error(`db backup: ${plainName} restores to sha256 ${restored}, the file is ${plainSha256}`);
    // The file must not have changed while it was read (a snapshot is written once, then renamed).
    if (fs.statSync(plainPath).size !== plainBytes) throw new Error(`db backup: ${plainName} changed while it was sealed`);
    const archive = fs.readFileSync(encFile);
    return {
      facts: { plainName, plainSha256, plainBytes, archiveSha256: createHash("sha256").update(archive).digest("hex"), archiveBytes: archive.length, pbkdf2Iterations: iterations },
      archive,
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Untracked config the server keeps outside `cfraser/`, bundled when the machine has it (a machine
 * that never set one up has none): the Fintual goal map (`fintualGoalsSnapshot.ts`).
 */
const OPTIONAL_CONFIG_FILES = ["server/data/fintual-goal-map.json"];

/**
 * The server's config files, paths relative to the repo: `.env` and `PARSERS.md` (both required:
 * a missing one throws), every top-level `*.json` / `*.md` of `cfraser/` that is not hidden
 * (the fetchers' and parsers' config, the stored cartola readings, the notes) and the
 * `OPTIONAL_CONFIG_FILES` present.
 */
export function configBundleFiles(repoRoot: string): string[] {
  for (const required of [".env", "PARSERS.md"]) {
    if (!fs.statSync(path.join(repoRoot, required), { throwIfNoEntry: false })?.isFile()) throw new Error(`db backup: ${required} is missing from ${repoRoot}`);
  }
  const cfraser = path.join(repoRoot, "cfraser");
  const extra = fs
    .readdirSync(cfraser, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith(".") && /\.(json|md)$/.test(e.name))
    .map((e) => path.join("cfraser", e.name))
    .sort();
  const optional = OPTIONAL_CONFIG_FILES.filter((rel) => fs.statSync(path.join(repoRoot, rel), { throwIfNoEntry: false })?.isFile());
  return [".env", "PARSERS.md", ...extra, ...optional];
}

/** The config files as one tar named after the snapshot, sealed like the snapshot. */
export async function sealConfigBundle(repoRoot: string, snapshotName: string, passphrase: string, opts: { iterations?: number } = {}): Promise<{ facts: SealedFacts; archive: Buffer; files: string[] }> {
  const files = configBundleFiles(repoRoot);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nw-config-backup-"));
  try {
    const tarFile = path.join(work, configBundleName(snapshotName));
    // Plain ustar-compatible archive: no macOS metadata entries (`._*`), so any tar unpacks it.
    await runTool("tar", ["--no-mac-metadata", "-cf", tarFile, "-C", repoRoot, ...files]);
    return { ...(await sealFile(tarFile, passphrase, opts)), files };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
