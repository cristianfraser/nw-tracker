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
 * that says which commit it booted), `npm` (snapshot, migrate, build), `curl` (the server's API and the push relay),
 * `lsof` and `sleep`. This runs in the home server's own test gate, beside the real server, so the environment is
 * built from nothing and the first check of each test is that the stand-ins are the ones found.
 */

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");

const STUBS: Record<string, string> = {
  launchctl: `
echo "launchctl $1" >>"$SBX/calls"
case "$1 $2" in *nw-tracker-ingest*) exit 1 ;; esac
boot() {
  git -C "$SBX/repo" rev-parse HEAD >"$SBX/booted"
  # A server that boots writes: the row a restore would lose.
  sqlite3 "$DB" "INSERT INTO written (by_sha) VALUES ('$(cat "$SBX/booted")');"
}
case "$1" in
  print) [[ -f "$SBX/booted" ]] ;;
  bootout) rm "$SBX/booted" ;;
  bootstrap) [[ ! -f "$SBX/booted" ]] && boot ;;
  kickstart) [[ -f "$SBX/booted" ]] && boot ;;
  *) exit 9 ;;
esac`,
  npm: `
args="$*"
case "$args" in
  *db:snapshot*)
    echo "npm snapshot $([[ -f "$SBX/booted" ]] && echo up || echo down)" >>"$SBX/calls"
    n=$(( $(ls "$SBX/repo/server/data/snapshots" | wc -l) + 1 ))
    if [[ "$n" == "\${FAIL_SNAPSHOT:-}" ]]; then exit 1; fi
    out="$SBX/repo/server/data/snapshots/2100010\${n}-000000-\${args##*--label=}.db"
    sqlite3 "$DB" ".backup '$out'"
    touch -t "2100010\${n}0000" "$out" ;;
  *-s\ migrate\ *)
    echo "npm migrate $([[ -f "$SBX/booted" ]] && echo up || echo down)" >>"$SBX/calls"
    for f in "$SBX"/repo/server/migrations/*.sql; do
      id="$(basename "$f")"
      [[ "$(sqlite3 "$DB" "SELECT COUNT(*) FROM schema_migrations WHERE id = '$id';")" == 0 ]] || continue
      if [[ "$id" == "\${FAIL_MIGRATION:-}" ]]; then echo "no such column" >&2; exit 1; fi
      sqlite3 "$DB" <"$f" && sqlite3 "$DB" "INSERT INTO schema_migrations (id) VALUES ('$id');"
    done ;;
  *register:market-symbols*) echo "npm register" >>"$SBX/calls"; [[ -z "\${FAIL_REGISTER:-}" ]] ;;
  *--outDir*) [[ -z "\${FAIL_BUILD:-}" ]] || exit 1; mkdir -p "$SBX/repo/client/\${args##*--outDir }" && echo page >"$SBX/repo/client/\${args##*--outDir }/index.html" ;;
  *) echo "npm stand-in: $args" >&2; exit 9 ;;
esac`,
  curl: `
url="\${@: -1}"
case "$*" in *ntfy.test*) echo "$*" >>"$SBX/pushes"; exit 0 ;; esac
[[ -f "$SBX/booted" ]] || exit 7
sha="$(cat "$SBX/booted")"
case "$*" in
  */api/health*) [[ "$sha" != "\${BROKEN_SHA:-}" ]] || exit 7; printf '{"version":{"sha":"%s"}}' "$sha" ;;
  */api/jobs/claim*) printf '{"job":{"id":7,"payload_json":"{\\\\"sha\\\\":\\\\"%s\\\\"}"},"waiting":null}\\n200' "$NEW_SHA" ;;
  */api/jobs/7/complete*) echo "$*" | grep -o '"ok":[a-z]*' >>"$SBX/calls"; printf '{}\\n200' ;;
  */api/jobs*) printf '{}\\n200' ;;
  *) echo "curl stand-in: $*" >&2; exit 9 ;;
esac`,
  // Listening while the server is up; nobody else has the database open.
  lsof: `case "$*" in *LISTEN*) [[ -f "$SBX/booted" ]] ;; *) [[ -n "\${DB_OPEN:-}" ]] ;; esac`,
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
  if (r.status == null) throw new Error(`the deploy script did not end: ${r.stderr}`);
  return r.status;
}

function query(sql: string): string[] {
  const db = new Database(dbFile);
  try {
    return db.prepare(sql).pluck().all() as string[];
  } finally {
    db.close();
  }
}

const head = () => git("rev-parse", "HEAD");
const booted = () => (fs.existsSync(`${sbx}/booted`) ? fs.readFileSync(`${sbx}/booted`, "utf8").trim() : null);
const text = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const calls = () => text(`${sbx}/calls`).split("\n").filter((l) => l !== "" && l !== "launchctl print");
const migrations = () => query("SELECT id FROM schema_migrations ORDER BY id");
const setAside = () => fs.readdirSync(path.join(repo, "server/data")).filter((f) => f.includes(".failed-deploy-"));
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

const TWO_MIGRATIONS = {
  "server/migrations/002_second.sql": "CREATE TABLE second (id INTEGER);",
  "server/migrations/003_third.sql": "CREATE TABLE third (id INTEGER);",
};

describe("server-deploy.sh", () => {
  it("migrates a stopped server's database, snapshot after the stop, and looks the symbols up once the new one answers", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { FAIL_REGISTER: "1" })).toBe(0);
    expect(calls()).toEqual([
      "npm snapshot up",
      "launchctl bootout",
      "npm snapshot down",
      "npm migrate down",
      "launchctl bootstrap",
      '"ok":true',
      "npm register",
    ]);
    expect([head(), booted()]).toEqual([v2, v2]);
    expect(migrations()).toHaveLength(3);
    expect(notifications()).toEqual(["Instruments not looked up after a deploy"]);
  });

  it("puts the database and the code back when a migration fails, the ones already applied included", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    expect(deploy(v2, { FAIL_MIGRATION: "003_third.sql" })).toBe(1);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(migrations()).toEqual(["001_first.sql"]);
    expect(query("SELECT name FROM sqlite_master WHERE name = 'second'")).toEqual([]);
    expect(setAside()).toHaveLength(1);
    expect(calls()).not.toContain("npm register");
    expect(notifications()).toEqual([`Deploy failed: ${v2.slice(0, 8)}`]);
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
    expect(query("SELECT by_sha FROM written")).toEqual([v2]);
    expect(text(`${sbx}/pushes`)).toContain("scripts/server-deploy.sh --undo");
    // A later run of the agent does not start it.
    expect(deploy(v2)).toBe(0);
    expect(booted()).toBeNull();

    // Refused while something else has the database open: nothing changes.
    expect(deploy(v2, { DB_OPEN: "1" }, ["--undo"])).toBe(1);
    expect([head(), booted(), migrations().length]).toEqual([v2, null, 3]);

    expect(deploy(v2, {}, ["--undo"])).toBe(0);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(migrations()).toEqual(["001_first.sql"]);
    expect(query("SELECT by_sha FROM written")).toEqual([v1]);
    expect(fs.readlinkSync(path.join(repo, "client/dist"))).toBe("builds/first");
    const [kept] = setAside();
    const aside = new Database(path.join(repo, "server/data", kept!));
    expect(aside.prepare("SELECT by_sha FROM written").pluck().all()).toEqual([v2]);
    aside.close();
    expect(deploy(v2, {}, ["--undo"])).toBe(1); // once
    expect(booted()).toBe(v1);
  });

  it("deploys a fix over a server left stopped, and goes back to the last one that worked when the fix fails too", () => {
    const v2 = push(TWO_MIGRATIONS, "v2");
    deploy(v2, { BROKEN_SHA: v2 });
    const v3 = push({ "app.txt": "3" }, "v3");
    expect(deploy(v3, { BROKEN_SHA: v3 })).toBe(1);
    expect([head(), booted()]).toEqual([v2, null]);
    const v4 = push({ "app.txt": "4" }, "v4");
    expect(deploy(v4, { FAIL_BUILD: "1" })).toBe(1);
    expect(booted()).toBeNull();
    expect(deploy(v4, {}, ["--undo"])).toBe(0);
    expect([head(), booted(), migrations().length]).toEqual([v1, v1, 1]);
    const v5 = push({ "app.txt": "5" }, "v5");
    expect(deploy(v5)).toBe(0);
    expect([head(), booted(), migrations().length]).toEqual([v5, v5, 3]);
    expect(deploy(v5, {}, ["--undo"])).toBe(1);
  });

  it("rolls the code back alone when no migration ran, and keeps the database", () => {
    const v2 = push({ "app.txt": "2" }, "v2");
    expect(deploy(v2, { BROKEN_SHA: v2 })).toBe(1);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(query("SELECT by_sha FROM written")).toEqual([v2, v1]);
    expect(setAside()).toEqual([]);

    const v3 = push(TWO_MIGRATIONS, "v3");
    expect(deploy(v3, { FAIL_SNAPSHOT: "3" })).toBe(1); // the one after the stop
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(migrations()).toEqual(["001_first.sql"]);
    expect(calls()).not.toContain("npm migrate down");

    // Stopped before it touched anything: the old server was never restarted.
    fs.rmSync(`${sbx}/calls`);
    const v4 = push({ "app.txt": "4" }, "v4");
    expect(deploy(v4, { FAIL_SNAPSHOT: "3" })).toBe(1);
    expect([head(), booted()]).toEqual([v1, v1]);
    expect(calls()).toEqual(["npm snapshot up", '"ok":false']);
  });
});
