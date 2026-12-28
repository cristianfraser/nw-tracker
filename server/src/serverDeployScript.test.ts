import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * scripts/server-deploy.sh from «the tests passed» on, run whole in a repository, a home folder and a database of
 * its own. Everything it would do to this machine goes through stand-ins on PATH: `launchctl` (the server is a file
 * that says which commit it booted, another says that launchd may not load it), `npm` (snapshot, migrate, build),
 * `node`, `curl` (the server's API and the push relay), `df`, `sync` and `sleep`. `sqlite3` and `lsof` on the database are the real ones.
 * This runs in the home server's own test gate, beside the real server, so the environment is
 * built from nothing and the first check of each test is that the stand-ins are the ones found.
 *
 * `KILL_AT` kills the script (-9, as a power cut does) from inside the stand-in it is waiting for.
 */

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");
const server = path.resolve(scripts, "../server");

const STUBS: Record<string, string> = {
  launchctl: `
echo "launchctl $1" >>"$SBX/calls"
case "$1 $2" in *nw-tracker-ingest*) exit 1 ;; esac
boot() {
  git -C "$SBX/repo" rev-parse HEAD >"$SBX/booted"
  # A server that boots writes: the row a restore would lose.
  sqlite3 "$DB" "INSERT INTO written (by_sha) VALUES ('$(cat "$SBX/booted")');"
  if [[ "\${KILL_AT:-}" == boot ]]; then kill -9 "$PPID"; fi
}
case "$1" in
  print) [[ -f "$SBX/booted" ]] ;;
  bootout) rm "$SBX/booted"; exit 36 ;; # «Operation now in progress», as the real one may
  bootstrap) [[ ! -f "$SBX/booted" && ! -f "$SBX/disabled" ]] && boot ;;
  kickstart) [[ -f "$SBX/booted" ]] && boot ;;
  disable) touch "$SBX/disabled" ;;
  enable) rm -f "$SBX/disabled" ;;
  *) exit 9 ;;
esac`,
  npm: `
args="$*"
up() { [[ -f "$SBX/booted" ]] && echo up || echo down; }
case "$args" in
  *db:snapshot*)
    echo "npm snapshot $(up)" >>"$SBX/calls"
    if [[ -n "\${REAL_SNAPSHOT:-}" ]]; then
      cd "${server}" && exec "${process.execPath}" --import tsx -e "import { createDbSnapshot } from './src/dbSnapshot.ts'; await createDbSnapshot({ sourcePath: process.env.DB, destDir: process.env.SBX + '/repo/server/data/snapshots', label: '\${args##*--label=}' });" --input-type=module
    fi
    n=$(( $(ls "$SBX/repo/server/data/snapshots" | wc -l) + 1 ))
    if [[ "$n" == "\${FAIL_SNAPSHOT:-}" ]]; then exit 1; fi
    out="$SBX/repo/server/data/snapshots/2100010\${n}-000000-\${args##*--label=}.db"
    sqlite3 "$DB" ".backup '$out'"
    if [[ "$n" == "\${TORN_SNAPSHOT:-}" ]]; then : >"$out"; fi
    touch -t "2100010\${n}0000" "$out" ;;
  *"migrate -w"*)
    echo "npm migrate $(up)" >>"$SBX/calls"
    # What a login, or an ingest run asking for the server, would find now.
    if launchctl bootstrap; then echo "the server was let in" >>"$SBX/calls"; fi
    for f in "$SBX"/repo/server/migrations/*.sql; do
      id="$(basename "$f")"
      [[ "$(sqlite3 "$DB" "SELECT COUNT(*) FROM schema_migrations WHERE id = '$id';")" == 0 ]] || continue
      { echo "BEGIN IMMEDIATE;"; cat "$f"; echo "INSERT INTO schema_migrations (id) VALUES ('$id'); COMMIT;"; } | sqlite3 -bail "$DB" || exit 1
      if [[ "\${KILL_AT:-}" == migrate ]]; then kill -9 "$PPID"; exit 0; fi
      if [[ "\${TERM_AT:-}" == migrate ]]; then TERM_AT=""; kill -TERM "$PPID"; /bin/sleep 0.5; fi
    done
    echo "npm migrate ended" >>"$SBX/calls" ;;
  "ci "*) echo "npm ci" >>"$SBX/calls"; [[ -z "\${FAIL_CI:-}" ]] ;;
  *register:market-symbols*)
    echo "npm register\${args#*--apply}" >>"$SBX/calls"
    [[ -z "\${LEFT_OVER:-}" ]] || echo "unregistered: $LEFT_OVER"
    [[ -z "\${FAIL_REGISTER:-}" ]] ;;
  *--outDir*)
    if [[ "\${KILL_AT:-}" == build ]]; then kill -9 "$PPID"; exit 1; fi
    [[ -z "\${FAIL_BUILD:-}" ]] || exit 1
    mkdir -p "$SBX/repo/client/\${args##*--outDir }" && echo page >"$SBX/repo/client/\${args##*--outDir }/index.html" ;;
  *) echo "npm stand-in: $args" >&2; exit 9 ;;
esac`,
  node: "exit 0",
  curl: `
url="\${@: -1}"
case "$*" in *ntfy.test*) echo "$*" >>"$SBX/pushes"; exit 0 ;; esac
[[ -f "$SBX/booted" ]] || exit 7
sha="$(cat "$SBX/booted")"
case "$*" in
  */api/health*) [[ "$sha" != "\${BROKEN_SHA:-}" && "$sha" != "\${BROKEN_TOO:-}" ]] || exit 7; printf '{"ok":true,"version":{"sha":"%s"}}' "$sha" ;;
  */api/jobs/claim*) printf '{"job":{"id":7,"payload_json":"{\\\\"sha\\\\":\\\\"%s\\\\"}"},"waiting":null}\\n200' "$NEW_SHA" ;;
  */api/jobs/7/heartbeat*) printf '{}\\n%s' "\${LEASE:-200}" ;;
  */api/jobs/7/complete*) echo "$*" | grep -o '"ok":[a-z]*' >>"$SBX/calls"; printf '{}\\n200' ;;
  */api/jobs*) printf '{}\\n200' ;;
  *) echo "curl stand-in: $*" >&2; exit 9 ;;
esac`,
  // Listening while the server is up; who has the database open is really asked.
  lsof: `case "$*" in *LISTEN*) [[ -f "$SBX/booted" ]] ;; *) exec /usr/sbin/lsof "$@" ;; esac`,
  df: `[[ -z "\${DISK_FULL:-}" ]] && exec /bin/df "$@"; printf 'Filesystem 1024-blocks Used Available\\n/dev/x 100 99 1\\n'`,
  sync: "exit 0",
  sleep: "exit 0",
};

let sbx = "";
let repo = "";
let dbFile = "";

const git = (...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { env: { ...baseEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" }, encoding: "utf8" }).trim();

function baseEnv(): Record<string, string> {
  return {
    PATH: `${sbx}/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: `${sbx}/home`,
    TMPDIR: sbx,
    SBX: sbx,
    DB: dbFile,
    PORT: "1", // nothing listens there, should a stand-in be missed
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    NW_DEPLOY_HEALTH_TRIES: "2",
    NW_DEPLOY_STOP_TRIES: "3",
    NTFY_TOPIC: "topic",
    NTFY_SERVER: "http://ntfy.test",
  };
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};

/** A commit with these files, pushed to the origin the script fetches. */
function push(files: Record<string, string>, title: string): string {
  const back = git("rev-parse", "HEAD");
  git("checkout", "-q", "-B", "next", "origin/main");
  for (const [f, text] of Object.entries(files)) write(f, text);
  git("add", "-A");
  git("commit", "-qm", title);
  git("push", "-q", "origin", "HEAD:main");
  const sha = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  expect(git("rev-parse", "HEAD")).toBe(back);
  return sha;
}

function deploy(sha: string, env: Record<string, string> = {}, args: string[] = []): number {
  fs.writeFileSync(path.join(repo, "cfraser/.deploy-gate-result"), `${sha} passed 1\n`);
  const r = spawnSync("bash", [path.join(repo, "scripts/server-deploy.sh"), ...args], { env: { ...baseEnv(), NEW_SHA: sha, ...env }, encoding: "utf8" });
  if (r.status == null && env.KILL_AT) return -9;
  if (r.status == null) throw new Error(`the deploy script did not end: ${r.stderr}`);
  return r.status;
}

function query(sql: string): string[] {
  const db = new Database(dbFile, { readonly: true });
  try {
    return db.prepare(sql).pluck().all() as string[];
  } finally {
    db.close();
  }
}

const head = () => git("rev-parse", "HEAD");
const booted = () => (fs.existsSync(`${sbx}/booted`) ? fs.readFileSync(`${sbx}/booted`, "utf8").trim() : null);
const text = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const calls = () => text(`${sbx}/calls`).split("\n").filter((l) => l !== "" && !/^launchctl (print|enable|disable)$/.test(l));
const migrations = () => query("SELECT id FROM schema_migrations ORDER BY id");
const setAside = () => fs.readdirSync(path.join(repo, "server/data")).filter((f) => /\.failed-deploy-.*\.db$/.test(f));
const notifications = () => query("SELECT title FROM app_messages WHERE kind = 'notification' ORDER BY id");

let v1 = "";

beforeEach(() => {
  sbx = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nw-deploy-")));
  repo = path.join(sbx, "repo");
  dbFile = path.join(repo, "server/data/nw-tracker.db");
  for (const d of ["bin", "home"]) fs.mkdirSync(path.join(sbx, d));
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(sbx, "bin", name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  for (const name of Object.keys(STUBS)) {
    expect(execFileSync("/bin/bash", ["-c", `command -v ${name}`], { env: baseEnv(), encoding: "utf8" }).trim()).toBe(path.join(sbx, "bin", name));
  }

  execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(sbx, "origin.git")], { env: baseEnv() });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: baseEnv() });
  git("remote", "add", "origin", path.join(sbx, "origin.git"));
  for (const f of ["server-deploy.sh", "notify.sh", "server-down-check.sh"]) write(`scripts/${f}`, fs.readFileSync(path.join(scripts, f), "utf8"));
  fs.chmodSync(path.join(repo, "scripts/server-down-check.sh"), 0o755);
  write(".gitignore", "cfraser/\nserver/data/\nclient/dist\nclient/builds\n");
  write("server/migrations/001_first.sql", "SELECT 1;");
  git("add", "-A");
  git("commit", "-qm", "v1");
  git("push", "-q", "origin", "main");
  git("fetch", "-q", "origin");
  v1 = head();

  for (const d of ["cfraser", "server/data/snapshots", "client/builds/first"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
  write("client/builds/first/index.html", "first");
  fs.symlinkSync("builds/first", path.join(repo, "client/dist"));
  const db = new Database(dbFile);
  db.pragma("journal_mode = WAL");
  db.exec(`CREATE TABLE schema_migrations (id TEXT PRIMARY KEY);
    INSERT INTO schema_migrations VALUES ('001_first.sql');
    CREATE TABLE written (id INTEGER PRIMARY KEY, by_sha TEXT);
    CREATE TABLE app_messages (id INTEGER PRIMARY KEY, kind TEXT, created_at TEXT DEFAULT (datetime('now')), title TEXT, body TEXT,
      condition_key TEXT, resolved_at TEXT, resolved_by TEXT, job_id INTEGER);`);
  db.close();
  fs.writeFileSync(`${sbx}/booted`, v1);
});

afterEach(() => {
  fs.rmSync(sbx, { recursive: true, force: true });
});

/** What the machine does after a power cut: everything stops, and at the login launchd loads the server unless it may not. */
function reboot(): void {
  fs.rmSync(`${sbx}/booted`, { force: true });
  spawnSync(path.join(sbx, "bin/launchctl"), ["bootstrap"], { env: baseEnv() });
}

/** Rows that are only in the write-ahead log, with no process holding the database: what a killed server leaves. */
function writeToWalOnly(rows: number): void {
  const db = new Database(dbFile);
  db.pragma("wal_autocheckpoint = 0");
  const ins = db.prepare("INSERT INTO written (by_sha) VALUES ('wal')");
  for (let i = 0; i < rows; i++) ins.run();
  for (const f of [dbFile, `${dbFile}-wal`]) fs.copyFileSync(f, `${f}.kept`);
  db.close();
  for (const f of [dbFile, `${dbFile}-wal`]) fs.renameSync(`${f}.kept`, f);
  fs.rmSync(`${dbFile}-shm`, { force: true });
  expect(fs.statSync(`${dbFile}-wal`).size).toBeGreaterThan(0);
}

const journal = () => fs.existsSync(path.join(repo, "cfraser/.deploy-journal"));
const startBlocked = () => fs.existsSync(`${sbx}/disabled`);
const count = (what: string) => query(`SELECT by_sha FROM written WHERE by_sha = '${what}'`).length;
const UNDO = ["--undo", "--discard-writes"];

const TWO_MIGRATIONS = {
  "server/migrations/002_second.sql": "CREATE TABLE second (id INTEGER);",
  "server/migrations/003_third.sql": "CREATE TABLE third (id INTEGER);",
};
const SECOND_FAILS = { ...TWO_MIGRATIONS, "server/migrations/003_third.sql": "DELETE FROM written; ALTER TABLE nowhere ADD COLUMN x INTEGER;" };

describe("server-deploy.sh", { timeout: 180_000 }, () => {
  it("migrates a stopped server's database, snapshot after the stop, and looks the symbols up once the new one answers", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { FAIL_REGISTER: "1" })).toBe(0);
    expect(calls()).toEqual([
      "npm snapshot up",
      "launchctl bootout",
      "npm snapshot down",
      "npm migrate down",
      "launchctl bootstrap", // refused: launchd may not load the server
      "npm migrate ended",
      "launchctl bootstrap",
      '"ok":true',
      "npm register",
    ]);
    expect([head(), booted()]).toEqual([v2, v2]);
    expect([journal(), startBlocked()]).toEqual([false, false]);
    expect(migrations()).toHaveLength(3);
    expect(notifications()).toEqual(["Instruments not looked up after a deploy"]);
  });

  it("puts the database and the code back when a migration fails, with what was only in the write-ahead log", () => {
    writeToWalOnly(500);
    const v2 = push(SECOND_FAILS, "v2");
    expect(deploy(v2, { REAL_SNAPSHOT: "1" })).toBe(1);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(migrations()).toEqual(["001_first.sql"]);
    expect(count("wal")).toBe(500);
    expect(query("SELECT name FROM sqlite_master WHERE name = 'second'")).toEqual([]);
    expect(setAside()).toHaveLength(1);
    expect(calls()).not.toContain("npm register");
    expect(notifications()).toEqual([`Deploy failed: ${v2.slice(0, 8)}`]);
    expect([journal(), startBlocked()]).toEqual([false, false]);
    // Not tried again.
    fs.rmSync(`${sbx}/calls`);
    expect(deploy(v2)).toBe(0);
    expect(calls()).toEqual([]);
  });

  it("leaves the server stopped when the new one ran on the migrated database, until --undo", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { BROKEN_SHA: v2 })).toBe(1);
    expect([head(), booted()]).toEqual([v2, null]);
    expect(migrations()).toHaveLength(3);
    expect(count(v2)).toBe(1);
    expect(text(`${sbx}/pushes`)).toContain("scripts/server-deploy.sh --undo");
    // Neither a later run of the agent nor a login starts it.
    expect(deploy(v2, { NW_SERVER_DOWN_AFTER_S: "0" })).toBe(0);
    reboot();
    expect(booted()).toBeNull();
    // Should that push not have gone out, the server-down one says the same.
    expect(query("SELECT body FROM app_messages WHERE condition_key = 'server-down'")[0]).toContain("scripts/server-deploy.sh --undo");

    // Says what is lost and does nothing.
    expect(deploy(v2, {}, ["--undo"])).toBe(3);
    expect([head(), booted(), migrations().length]).toEqual([v2, null, 3]);

    // Refused while something else has the database open: nothing changes.
    const reader = new Database(dbFile);
    expect(deploy(v2, {}, UNDO)).toBe(1);
    reader.close();
    expect([head(), booted(), migrations().length]).toEqual([v2, null, 3]);

    // The backups' pruning may have taken the snapshot.
    for (const f of fs.readdirSync(path.join(repo, "server/data/snapshots"))) fs.rmSync(path.join(repo, "server/data/snapshots", f));
    expect(deploy(v2, {}, UNDO)).toBe(0);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(migrations()).toEqual(["001_first.sql"]);
    expect(query("SELECT by_sha FROM written")).toEqual([v1]);
    expect(fs.readlinkSync(path.join(repo, "client/dist"))).toBe("builds/first");
    const [kept] = setAside();
    const aside = new Database(path.join(repo, "server/data", kept!));
    expect(aside.prepare("SELECT by_sha FROM written").pluck().all()).toEqual([v2]);
    aside.close();
    expect(deploy(v2, {}, UNDO)).toBe(1); // once
    expect([booted(), count(v1)]).toEqual([v1, 1]);
    expect(deploy(v2)).toBe(0); // and the commit is not deployed again by itself
    expect(head()).toBe(v1);
  });

  it("an undo whose packages do not install is gone on with by the next run, which leaves the database alone", () => {
    const v2 = push({ ...TWO_MIGRATIONS, "package.json": "{}" }, "v2");
    deploy(v2, { BROKEN_SHA: v2 });
    expect(deploy(v2, { FAIL_CI: "1", BROKEN_TOO: v1 }, UNDO)).toBe(1);
    expect([head(), journal(), count(v1)]).toEqual([v1, true, 1]);
    expect(deploy(v2, { BROKEN_TOO: v1 })).toBe(0);
    expect(journal()).toBe(true);
    expect(deploy(v2)).toBe(0);
    expect([head(), booted(), journal(), startBlocked()]).toEqual([v1, v1, false, false]);
    expect(count(v1)).toBe(2); // the first start's row is still there
    expect(setAside()).toHaveLength(1);
  });

  it("deploys a fix over a server left stopped, and goes back to the last one that worked when the fix fails too", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    deploy(v2, { BROKEN_SHA: v2 });
    const v3 = push({ "app.txt": "3" }, "v3");
    expect(deploy(v3, { BROKEN_SHA: v3 })).toBe(1);
    expect([head(), booted()]).toEqual([v2, null]);
    const v4 = push({ "app.txt": "4" }, "v4");
    expect(deploy(v4, { FAIL_BUILD: "1" })).toBe(1);
    expect([booted(), startBlocked()]).toEqual([null, true]);
    expect(deploy(v4, {}, UNDO)).toBe(0);
    expect([head(), booted(), migrations().length]).toEqual([v1, v1, 1]);
    const v5 = push({ "app.txt": "5" }, "v5");
    expect(deploy(v5)).toBe(0);
    expect([head(), booted(), migrations().length]).toEqual([v5, v5, 3]);
    expect(deploy(v5, {}, UNDO)).toBe(1);
  });

  it("rolls the code back alone when no migration ran, and keeps the database", () => {
    const v2 = push({ "app.txt": "2" }, "v2");
    expect(deploy(v2, { BROKEN_SHA: v2 })).toBe(1);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(query("SELECT by_sha FROM written")).toEqual([v2, v1]);
    expect(setAside()).toEqual([]);

    // The snapshot after the stop fails, or is not a database: no migration runs.
    const v3 = push(TWO_MIGRATIONS, "v3");
    expect(deploy(v3, { FAIL_SNAPSHOT: "3" })).toBe(1);
    const v4 = push({ "app.txt": "4" }, "v4");
    expect(deploy(v4, { TORN_SNAPSHOT: "4" })).toBe(1);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(migrations()).toEqual(["001_first.sql"]);
    expect(calls()).not.toContain("npm migrate down");
  });

  it("does not touch the server when it fails before the checkout moved, or while the new code is built", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { FAIL_SNAPSHOT: "1" })).toBe(1);
    expect(calls()).toEqual(["npm snapshot up", '"ok":false']);
    // By hand, the same commit again.
    expect(deploy(v2, { DISK_FULL: "1" }, ["--skip-tests"])).toBe(1);
    // An untracked file in the way of the checkout.
    write("server/migrations/002_second.sql", "SELECT 2;");
    expect(deploy(v2, {}, ["--skip-tests"])).toBe(1);
    expect([head(), text(path.join(repo, "server/migrations/002_second.sql"))]).toEqual([v1, "SELECT 2;"]);
    fs.rmSync(path.join(repo, "server/migrations/002_second.sql"));
    expect(deploy(v2, { FAIL_BUILD: "1" }, ["--skip-tests"])).toBe(1);
    // Its lease ran out during the build: an ingest run may be on.
    expect(deploy(v2, { LEASE: "409" }, ["--skip-tests"])).toBe(1);
    expect([head(), booted(), query("SELECT by_sha FROM written").length]).toEqual([v1, v1, 0]);
    expect(calls().filter((c) => c.startsWith("launchctl"))).toEqual([]);
    expect([journal(), startBlocked()]).toEqual([false, false]);
    expect(deploy(v2, {}, ["--skip-tests"])).toBe(0);
    expect(booted()).toBe(v2);
  });

  it.each(["build", "migrate"])("a deploy cut off at «%s» is taken back by the next run; the reboot before it starts nothing", (at) => {
    writeToWalOnly(20);
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { KILL_AT: at })).toBe(-9);
    expect(journal()).toBe(true);
    reboot();
    expect(booted()).toBeNull();
    expect(migrations()).toHaveLength(at === "migrate" ? 2 : 1);
    // Another process has the dead run's number now.
    fs.writeFileSync(path.join(repo, "cfraser/.deploy.lock/pid"), `${process.pid}\n`);
    expect(deploy(v2)).toBe(0);
    expect([head(), booted(), journal(), startBlocked()]).toEqual([v1, v1, false, false]);
    expect(migrations()).toEqual(["001_first.sql"]);
    expect(count("wal")).toBe(20);
    // Asked for by hand, it goes through.
    expect(deploy(v2, {}, ["--skip-tests"])).toBe(0);
    expect([booted(), migrations().length, count("wal")]).toEqual([v2, 3, 20]);
  });

  it("a deploy cut off once the new server may have started goes forward, or is left to a person", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { KILL_AT: "boot" })).toBe(-9);
    reboot();
    expect(booted()).toBe(v2);
    expect(deploy(v2)).toBe(0);
    expect([head(), booted(), journal()]).toEqual([v2, v2, false]);
    expect(calls()).toContain("npm register");

    const v3 = push({ "server/migrations/004_fourth.sql": "CREATE TABLE fourth (id INTEGER);" }, "v3");
    expect(deploy(v3, { KILL_AT: "boot" })).toBe(-9);
    reboot();
    expect(deploy(v3, { BROKEN_SHA: v3 })).toBe(0);
    expect([head(), booted(), startBlocked(), journal()]).toEqual([v3, null, true, false]);
    expect(count(v3)).toBeGreaterThan(0);
  });

  it("a run killed while the old server was up leaves that server as it is", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { KILL_AT: "build" })).toBe(-9);
    expect(deploy(v2)).toBe(0);
    expect([head(), booted(), journal(), startBlocked()]).toEqual([v1, v1, false, false]);
    expect(calls().filter((c) => c.startsWith("launchctl"))).toEqual([]);
  });

  it("a stop signal waits for the migration under way, then puts the database back", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { TERM_AT: "migrate" })).toBe(143);
    expect(calls()).toContain("npm migrate ended");
    expect([head(), booted(), migrations().length, journal()]).toEqual([v1, v1, 1, false]);
  });

  it("asks again every hour for the instruments a deploy could not register", () => {
    const v2 = push({ "app.txt": "2" }, "v2");
    expect(deploy(v2, { LEFT_OVER: "VTA,VTB" })).toBe(0);
    fs.rmSync(`${sbx}/calls`);
    expect(deploy(v2)).toBe(0);
    expect(calls()).toEqual([]);
    const left = path.join(repo, "cfraser/.unregistered-symbols");
    const old = new Date(Date.now() - 2 * 3_600_000);
    fs.utimesSync(left, old, old);
    expect(deploy(v2, { LEFT_OVER: "VTB" })).toBe(0);
    expect(calls()).toEqual(["npm register --only=VTA,VTB --quiet"]);
    fs.utimesSync(left, old, old);
    expect(deploy(v2)).toBe(0);
    expect(calls().at(-1)).toBe("npm register --only=VTB --quiet");
    expect(fs.existsSync(left)).toBe(false);
  });
});
