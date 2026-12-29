import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * scripts/install.sh and scripts/npm-lock-check.mjs, run whole in a clone and a home folder of their own. Every tool
 * that could install something is a stand-in in `bin/`, which logs its call; the environment is built from nothing, so
 * no Homebrew, nvm or profile of this Mac is reached, and the first check of each test is that they are the ones found.
 */

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts");
const VERSION = "24.18.0";

const TOOLS = ["pdftotext", "qpdf", "uv"] as const;
const log = 'echo "$(basename "$0") $*" >>"$SBX/calls"';
const STUBS: Record<string, string> = {
  uname: 'echo "${FAKE_OS:-Darwin}"',
  "xcode-select": '[[ -z "${NO_APPLE_TOOLS:-}" ]] && echo "$SBX/clt"',
  // With no command line tools the real one opens Apple's window.
  git: `if [[ -n "\${NO_APPLE_TOOLS:-}" ]]; then echo "git opened a window" >>"$SBX/calls"; exit 1; fi
if [[ -n "\${GIT_FAILS:-}" ]]; then echo "xcrun: error: invalid active developer path" >&2; exit "$GIT_FAILS"; fi
case "$*" in *rev-parse*) [[ -z "\${NOT_A_CLONE:-}" ]] || exit 128 ;; esac
case "$*" in *HEAD*) echo abc ;; esac`,
  brew: `${log}
[[ -z "\${FAIL_BREW:-}" ]] || exit 1
shift
for f in "$@"; do [[ "$f" == poppler ]] && f=pdftotext; cp "$SBX/spare/$f" "$SBX/bin/$f"; done`,
  pdftotext: "exit 0",
  qpdf: "exit 0",
  uv: `${log}
mkdir -p .venv/bin && cp "$SBX/spare/python" .venv/bin/python && : >"$SBX/python-behind"`,
  python: 'cat "$SBX/python-behind"',
  node: `if [[ "$1" == --version ]]; then echo "v\${FAKE_NODE:-${VERSION}}"; else exec "${process.execPath}" "$@"; fi`,
  npm: `case "$*" in
  ci) ${log}; [[ -z "\${FAIL_CI:-}" ]] || exit 1; mkdir -p node_modules && cp package-lock.json node_modules/.package-lock.json ;;
  *check:machine*) cat "$SBX/verdict"; [[ ! -s "$SBX/verdict" ]] ;;
  *) echo "npm stand-in: $*" >&2; exit 9 ;;
esac`,
  curl: log,
  sudo: log,
};
const NVM = `nvm() {
  case "$1" in
    version) if [[ -x "$NVM_DIR/node/node" ]]; then echo "v$2"; else echo N/A; return 3; fi ;;
    install) echo "nvm install $2" >>"$SBX/calls"; mkdir -p "$NVM_DIR/node" && cp "$SBX/spare/node" "$NVM_DIR/node/node" ;;
    use) [[ -x "$NVM_DIR/node/node" ]] && PATH="$NVM_DIR/node:$PATH" ;;
  esac
}`;

const LOCK = { packages: { "": {}, server: { version: "1.0.0" }, "node_modules/a": { version: "1.0.0" }, "server/node_modules/b": { version: "2.0.0" }, "node_modules/other-platform": { version: "3.0.0", optional: true } } };

let sbx = "";
const at = (...parts: string[]): string => path.join(sbx, ...parts);
const put = (file: string, text: string, mode = 0o644): void => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text, { mode });
};
const stub = (file: string, name: string): void => put(file, `#!/bin/bash\n${STUBS[name]}\n`, 0o755);
const remove = (...files: string[]): void => files.forEach((file) => fs.rmSync(at(file), { recursive: true, force: true }));
const calls = (): string[] => (fs.existsSync(at("calls")) ? fs.readFileSync(at("calls"), "utf8").split("\n").filter(Boolean) : []);
const installed = (lock: unknown = LOCK): void => put("home/nw/node_modules/.package-lock.json", JSON.stringify(lock));

/** Every path of the sandbox with its size, its change time and what it holds. */
const tree = (): string[] =>
  (fs.readdirSync(sbx, { recursive: true }) as string[]).sort().map((file) => {
    const stat = fs.lstatSync(at(file));
    return `${file} ${stat.mtimeMs} ${stat.isFile() ? fs.readFileSync(at(file), "utf8") : ""}`;
  });

function run(args: string[] = [], env: Record<string, string> = {}): { code: number | null; out: string } {
  const full = { SBX: sbx, HOME: at("home"), PATH: `${at("bin")}:/usr/bin:/bin`, NW_BREW_PREFIXES: at("brew"), ...env };
  const found = spawnSync("/bin/bash", ["-c", "for t in brew nvm pdftotext qpdf uv node npm git xcode-select curl sudo; do command -v $t; done"], { env: full, encoding: "utf8" });
  expect(found.stdout.split("\n").filter((line) => line !== "" && !line.startsWith(sbx))).toEqual([]);
  const r = spawnSync("/bin/bash", [at("home/nw/scripts/install.sh"), ...args], { env: full, cwd: sbx, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A Mac with everything in place, the setup not run. */
beforeEach(() => {
  sbx = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nw-install-")));
  for (const name of Object.keys(STUBS)) stub(name === "python" ? "spare/python" : `bin/${name}`, name);
  for (const name of [...TOOLS, "node"]) stub(`spare/${name}`, name);
  for (const file of ["install.sh", "npm-lock-check.mjs"]) put(`home/nw/scripts/${file}`, fs.readFileSync(path.join(scripts, file), "utf8"), 0o755);
  put("home/nw/.nvmrc", `${VERSION}\n`);
  put("home/nw/package-lock.json", JSON.stringify(LOCK));
  installed();
  stub("home/nw/ingest/python/.venv/bin/python", "python");
  put("python-behind", "");
  put("verdict", "");
});
afterEach(() => fs.rmSync(sbx, { recursive: true, force: true }));

/** A new Mac: Apple's tools, Homebrew and nvm are there (the person's part), and nothing else. */
function newMac(): void {
  remove(...TOOLS.map((t) => `bin/${t}`), "bin/node", "home/nw/node_modules", "home/nw/ingest/python/.venv");
  put("home/.nvm/nvm.sh", NVM);
}

// Each run starts some thirty processes: 2 to 3 s alone, several times that on a busy machine.
describe("scripts/install.sh", { timeout: 60_000 }, () => {
  it("installs nothing where nothing is missing, and names the setup or the start as what is next", () => {
    const first = run();
    expect(first).toMatchObject({ code: 0, out: expect.stringMatching(new RegExp(`run it yourself[\\s\\S]*cd "${at("home/nw")}" && npm run setup\\n$`)) });
    put("home/nw/cfraser/setup.json", "{}");
    expect(run().out).toMatch(/&& npm start\n$/);
    expect(calls()).toEqual([]);
  });

  it("on a new Mac it installs the tools, Node, the packages and the Python environment, each named first", () => {
    newMac();
    const { code, out } = run();
    expect(out).toMatch(/Installing poppler qpdf uv.*\n[\s\S]*Installing Node 24\.18\.0[\s\S]*Installing the app's packages[\s\S]*Installing the Python environment/);
    expect(calls()).toEqual(["brew install poppler qpdf uv", `nvm install ${VERSION}`, "npm ci", "uv sync --frozen"]);
    expect(code).toBe(0);
    // The next command loads nvm itself: the window it is typed in may not have it. No profile was written.
    expect(out).toContain(`. "${at("home/.nvm/nvm.sh")}" && nvm use && npm run setup`);
    expect(out).toContain("new terminal windows will not load it");
    expect(fs.readdirSync(at("home")).sort()).toEqual([".nvm", "nw"]);
    // Run again, it has nothing left to do.
    fs.rmSync(at("calls"));
    expect(run().code).toBe(0);
    expect(calls()).toEqual([]);
  });

  const personal: { name: string; env?: Record<string, string>; take?: string[]; says: string }[] = [
    { name: "Apple's command line tools", env: { NO_APPLE_TOOLS: "1" }, says: "xcode-select --install" },
    { name: "Xcode's license", env: { GIT_FAILS: "69" }, says: "sudo xcodebuild -license accept" },
    { name: "command line tools that no longer run", env: { GIT_FAILS: "1" }, says: "xcrun: error: invalid active developer path" },
    { name: "a ZIP download", env: { NOT_A_CLONE: "1" }, says: "git clone https://github.com/cristianfraser/nw-tracker.git" },
    { name: "Homebrew", take: ["bin/brew", "bin/qpdf"], says: "Homebrew/install/HEAD/install.sh" },
    { name: "nvm", take: ["bin/node"], says: "github.com/nvm-sh/nvm#installing-and-updating" },
  ];
  it.each(personal)("stops at $name with the person's command, and runs none of it", ({ env, take = [], says }) => {
    // Something after it is missing too: it is not reached.
    remove(...take, "home/nw/node_modules");
    const { code, out } = run([], env);
    expect(code).toBe(1);
    expect(out).toContain("For you to do:");
    expect(out).toContain(says);
    expect(out).toMatch(/Then run this again: ".*\/scripts\/install\.sh"\n$/);
    expect(calls()).toEqual([]);
  });

  it.each([
    ["poppler", ["bin/pdftotext"], "brew install poppler"],
    ["qpdf", ["bin/qpdf"], "brew install qpdf"],
    ["uv", ["bin/uv"], "brew install uv"],
    ["the packages", ["home/nw/node_modules"], "npm ci"],
    ["the Python environment", ["home/nw/ingest/python/.venv"], "uv sync --frozen"],
  ])("installs %s alone when it alone is missing, and --check only says so", (_name, take, call) => {
    remove(...take);
    const before = tree();
    const checked = run(["--check"]);
    expect(checked).toMatchObject({ code: 1, out: expect.stringMatching(/scripts\/install\.sh installs it: .*\n[\s\S]*Not ready yet: see MISSING above/) });
    expect(checked.out.match(/MISSING  /g)).toHaveLength(1);
    expect(tree()).toEqual(before);
    expect(run().code).toBe(0);
    expect(calls()).toEqual([call]);
  });

  it("--check does not say twice what the app's own check finds too, and keeps the rest of it", () => {
    remove("bin/qpdf", "home/nw/ingest/python/.venv");
    put("verdict", "The PDF tools are missing (qpdf).\nThe Python environment of the PDF parsers is not built.\n");
    expect(run(["--check"]).out).not.toContain("own check");
    put("verdict", "The Python environment of the PDF parsers is not built.\nThe database module did not build.\n");
    const { code, out } = run(["--check"]);
    expect(code).toBe(1);
    expect(out).toMatch(/own check says:\nThe database module did not build\.\n/);
  });

  it("--check names everything missing at once, and changes nothing", () => {
    newMac();
    remove("bin/brew", "home/.nvm");
    const before = tree();
    const { code, out } = run(["--check"], { NO_APPLE_TOOLS: "1" });
    expect(code).toBe(1);
    for (const missing of ["xcode-select --install", "Homebrew/install", "brew install poppler qpdf uv", "nvm-sh/nvm", "checked once Node is there"]) expect(out).toContain(missing);
    expect(tree()).toEqual(before);
  });

  it("finds Homebrew that is not on PATH, and says what new terminal windows lack only when no profile has it", () => {
    remove("bin/brew", "bin/qpdf");
    stub("brew/bin/brew", "brew");
    const first = run();
    expect(first.code).toBe(0);
    expect(calls()).toEqual(["brew install qpdf"]);
    expect(first.out).toContain("new terminal windows will not find it");
    expect(first.out).toContain(`eval "$(${at("brew/bin/brew")} shellenv)" && npm run setup`);
    put("home/.zprofile", 'eval "$(/x/bin/brew shellenv)"\n');
    expect(run().out).not.toContain("new terminal windows");
  });

  it("with Homebrew's nvm, the command it names says where Node went", () => {
    newMac();
    remove("home/.nvm/nvm.sh");
    // Beside the `brew` on PATH, `bin/brew`.
    put("opt/nvm/nvm.sh", NVM);
    const { code, out } = run();
    expect(code).toBe(0);
    expect(out).toContain(`export NVM_DIR="${at("home/.nvm")}" && . "${at("opt/nvm/nvm.sh")}" && nvm use && npm run setup`);
  });

  it("asks for no Homebrew where the tools came another way", () => {
    remove("bin/brew");
    expect(run().code).toBe(0);
  });

  it("another Node on PATH is not enough: npm refuses it", () => {
    put("home/.nvm/nvm.sh", NVM);
    const { code } = run([], { FAKE_NODE: "24.20.1" });
    // The stand-in nvm brings the same stand-in Node, so what it installed still reads as the other version.
    expect(code).toBe(1);
    expect(calls()).toEqual([`nvm install ${VERSION}`]);
  });

  it("replaces packages and a Python environment of another version", () => {
    installed({ packages: { ...LOCK.packages, "node_modules/a": { version: "0.9.0" } } });
    put("python-behind", "reader-kit is 1.9, not 2.0\n");
    expect(run().code).toBe(0);
    expect(calls()).toEqual(["npm ci", "uv sync --frozen"]);
  });

  it("stops at an install that fails", () => {
    newMac();
    const { code, out } = run([], { FAIL_BREW: "1" });
    expect(code).toBe(1);
    expect(out).toContain("That did not work: brew install poppler qpdf uv");
    expect(calls()).toEqual(["brew install poppler qpdf uv"]);
  });

  it("is not ready while the app's own check names something, which it prints as it is", () => {
    put("verdict", "Google Chrome is not installed. Fix: brew install --cask google-chrome\n");
    for (const args of [[], ["--check"]]) {
      expect(run(args)).toMatchObject({ code: 1, out: expect.stringContaining("Fix: brew install --cask google-chrome") });
    }
    expect(calls()).toEqual([]);
  });

  it("runs on a Mac only, and a mistyped --check installs nothing", () => {
    newMac();
    expect(run([], { FAKE_OS: "Linux" })).toMatchObject({ code: 1, out: expect.stringContaining("on a Mac only") });
    expect(run(["--chek"]).code).toBe(2);
    expect(calls()).toEqual([]);
  });
});

describe("scripts/npm-lock-check.mjs", { timeout: 60_000 }, () => {
  const check = (): { status: number | null; stdout: string } => spawnSync(process.execPath, [path.join(scripts, "npm-lock-check.mjs"), at("home/nw")], { encoding: "utf8" });

  it("holds when every package is at its version, an optional one aside", () => {
    installed({ packages: { "node_modules/a": { version: "1.0.0" }, "server/node_modules/b": { version: "2.0.0" } } });
    expect(check()).toMatchObject({ status: 0, stdout: "" });
  });

  it("names a package that is missing or at another version, and an install that never ended", () => {
    installed({ packages: { "node_modules/a": { version: "1.0.1" } } });
    expect(check()).toMatchObject({ status: 1, stdout: expect.stringMatching(/\(a, b\)\. Fix.*npm ci/) });
    remove("home/nw/node_modules/.package-lock.json");
    expect(check()).toMatchObject({ status: 1, stdout: expect.stringMatching(/not installed.*npm ci/) });
  });
});
