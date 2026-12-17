import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { chromium as patchrightChromium } from "patchright-core";
import { ensureDir, resolveBrowserProfileDir } from "./paths.js";
import type { BankName } from "./config.js";
import { log } from "./log.js";
import { findProfileHolders } from "./processTree.js";

export type LaunchOptions = {
  /** The bank's own profile (`resolveBrowserProfileDir`); a reader that is no bank names `profileDir` instead. */
  bank?: BankName;
  /** An explicit profile directory, for a page read that is no bank session (`resolveSantanderPromosProfileDir`). */
  profileDir?: string;
  headless: boolean;
  /** Park the window off-screen: a real (non-headless) Chrome the user never sees. */
  background?: boolean;
  slowMoMs?: number;
  /** Which driver launches Chrome (`SANTANDER_BROWSER_PATCHRIGHT`, an experiment); Playwright when unset. */
  engine?: BrowserEngine;
};

/**
 * `patchright` = patchright-core, a Playwright fork that leaves out the CDP traces a page can see
 * (Runtime.enable, the automation switches, `navigator.webdriver`). Same API: its context is used as
 * Playwright's. Two differences callers must respect: `page.evaluate` runs in an isolated world (it
 * sees the DOM, not the page's own globals; `waitForFunction` runs in the page's world, so globals
 * such as `window.__nwInlineDownloads` are read through it), and init scripts arrive as an injected
 * `<script>` in each HTML document.
 */
export type BrowserEngine = "playwright" | "patchright";

/** Patchright's window size: a plain switch, no viewport emulation (an emulated viewport is a tell). */
const PATCHRIGHT_WINDOW_ARGS = ["--window-size=1440,900"];

/**
 * Santander's edge blocks headless Chrome — both the classic mode and `--headless=new`
 * (probed 2026-08-04, all three variants). A normally-rendering window positioned off-screen is
 * served the real site, so that is how an unattended run stays out of the way.
 */
const OFF_SCREEN_ARGS = ["--window-position=-3000,-3000"];

/**
 * After a crash (Chrome 152 crashed three nights running, 2026-08-31 → 09-04) the next launch opens
 * a «Restore pages? Chrome didn't shut down correctly» bubble over the toolbar. It is browser UI,
 * not page content, so it never blocks a click — but it invites a human who finds the window to
 * restore old tabs into a scraper session. A documented switch, not one Chrome flags as unsupported.
 */
const COMMON_ARGS = ["--hide-crash-restore-bubble"];

/**
 * Hide the automation marker without passing a command-line flag.
 *
 * Playwright drives Chrome over CDP, which sets `navigator.webdriver = true`; both banks read it,
 * and it follows the whole browser instance (a hand-opened tab in the same window was refused too).
 * The obvious fix — `--disable-blink-features=AutomationControlled` — backfires: Chrome answers it
 * with a persistent "You are using an unsupported command-line flag" infobar, which is itself an
 * automation tell and shrinks the viewport. Overriding the property in an init script achieves the
 * same thing with no flag and no banner.
 *
 * The rate limit in `runGuard.ts` matters as much as this does: the escalation followed a burst of
 * development runs, not the daily pattern this exists to serve.
 */
const HIDE_WEBDRIVER_INIT_SCRIPT = `Object.defineProperty(navigator, 'webdriver', { get: () => undefined });`;

/**
 * Keep browser-built files out of Chrome's downloader.
 *
 * Santander's «Descargar últimos movimientos» builds the xlsx IN the page and hands it to the
 * browser as an \`<a download href="data:…;base64,…">\` click — no HTTP request at all (probed
 * 2026-09-09). Chrome 152 (152.0.7977.76 → .83) crashes its browser process while handling exactly
 * that download under CDP — SIGSEGV/SIGTRAP on CrBrowserMain, one crash report per attempt, the
 * first with a URL fragment of the page route as the faulting address — intermittently since
 * 2026-08-31 and twice in a row on 2026-09-09, taking every later step of the run with it. The
 * bytes are already in the page, so the download is intercepted before Chrome sees it: the
 * anchor's data: (or blob:, read back as a data URL) href and its \`download\` name are stashed on
 * \`window.__nwInlineDownloads\`, where \`downloadTo\` (wait.ts) collects and writes them. Both
 * trigger styles are covered — \`a.click()\` (prototype patch) and a dispatched MouseEvent, which
 * is what FileSaver-style helpers use (capturing document listener). Anchors that point at a real
 * URL are left alone and still reach Playwright's download event.
 */
const CAPTURE_INLINE_DOWNLOADS_INIT_SCRIPT = `(() => {
  const stash = (window.__nwInlineDownloads = window.__nwInlineDownloads || []);
  const isInline = (href) => typeof href === "string" && (href.startsWith("data:") || href.startsWith("blob:"));
  const capture = (anchor) => {
    const name = anchor.getAttribute("download") || "";
    const href = anchor.href;
    if (href.startsWith("data:")) { stash.push({ name, href }); return; }
    fetch(href)
      .then((r) => r.blob())
      .then((blob) => new Promise((resolve) => { const fr = new FileReader(); fr.onload = () => resolve(fr.result); fr.readAsDataURL(blob); }))
      .then((dataUrl) => stash.push({ name, href: dataUrl }));
  };
  const nativeClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.hasAttribute("download") && isInline(this.href)) { capture(this); return; }
    return nativeClick.call(this);
  };
  document.addEventListener("click", (event) => {
    const anchor = event.target && event.target.closest ? event.target.closest("a[download]") : null;
    if (!anchor || !isInline(anchor.href)) return;
    event.preventDefault();
    capture(anchor);
  }, true);
})();`;

/**
 * Turn off Chrome's password manager for this profile.
 *
 * Once Chrome has offered to save the bank login, it autofills the form on every later run. The
 * autofilled RUT is already in the field when the script types, and the input's formatter merges the
 * two into an invalid RUT ("1.234.567.851-8"), so the login silently fails. Disabling the credential
 * service removes the cause; `login.ts` still clears and verifies each field as a backstop.
 */
function disablePasswordManager(profileDir: string): void {
  const prefsFile = path.join(profileDir, "Default", "Preferences");
  let prefs: Record<string, unknown> = {};
  if (fs.existsSync(prefsFile)) {
    try {
      // json-ok: Chrome's own Preferences file: two keys are set and it is written back, a corrupt one is replaced
      prefs = JSON.parse(fs.readFileSync(prefsFile, "utf8")) as Record<string, unknown>;
    } catch {
      // A corrupt profile pref file is Chrome's to rebuild — start from an empty object.
      prefs = {};
    }
  }
  prefs.credentials_enable_service = false;
  prefs.credentials_enable_autosignin = false;
  const profile = (prefs.profile ?? {}) as Record<string, unknown>;
  profile.password_manager_enabled = false;
  prefs.profile = profile;
  fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
  fs.writeFileSync(prefsFile, JSON.stringify(prefs));
}

/**
 * Keep the display awake while a browser is open (macOS only), and wake it first.
 *
 * The home server runs with its lid closed and lets the display sleep after two minutes. With the
 * display asleep Chrome draws nothing: on 2026-11-01 the logged-in Santander session's views stayed
 * blank, their API calls came late or never, and `page.screenshot` timed out. `caffeinate -u`
 * declares the user active, which turns the display on even with the lid closed, and `-d` keeps it
 * on; `-w` ends the assertion with this process if the browser is never closed.
 */
function keepDisplayAwake(): () => void {
  if (process.platform !== "darwin") return () => {};
  const child = spawn("caffeinate", ["-d", "-u", "-w", String(process.pid)], { stdio: "ignore" });
  child.on("error", (err) => log(`(caffeinate could not start: ${err.message} — the display may sleep)`));
  child.unref();
  return () => {
    child.kill();
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether every pid is gone within `ms`. */
async function allGone(pids: readonly number[], ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms && pids.some(isAlive); waited += 200) await sleep(200);
  return !pids.some(isAlive);
}

function signalEach(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  }
}

/**
 * End a Chrome an earlier run left holding this profile, before launching into it.
 *
 * Playwright starts Chrome in a process group of its own, so a step the runner killed can leave
 * it behind, reparented to launchd and holding the profile's lock: on 2026-12-15 a Santander
 * promotions read hung mid-launch, was killed, and its Chrome kept the profile. Only this user's
 * processes naming exactly this profile are ended; once they are gone the lock they left
 * (`SingletonLock`, a dangling symlink) is removed. One that survives SIGKILL fails the launch.
 */
async function endLeftoverProfileHolders(profileDir: string): Promise<void> {
  const holders = findProfileHolders(profileDir);
  if (holders.length === 0) return;
  log(`a leftover Chrome holds the profile (pid ${holders.join(", ")}): SIGTERM`);
  signalEach(holders, "SIGTERM");
  if (!(await allGone(holders, 5000))) {
    log(`leftover Chrome still alive after SIGTERM: SIGKILL`);
    signalEach(holders, "SIGKILL");
    if (!(await allGone(holders, 5000))) throw new Error(`a leftover Chrome (pid ${holders.filter(isAlive).join(", ")}) still holds ${profileDir} after SIGKILL`);
  }
  fs.rmSync(path.join(profileDir, "SingletonLock"), { force: true });
  log("leftover Chrome ended, its profile lock removed");
}

/**
 * Launch the user's installed Chrome against a dedicated profile directory.
 *
 * A persistent profile (rather than a fresh incognito context per run) is deliberate: it keeps
 * cookies and device trust between nightly runs, which is what stops a bank from treating every
 * run as a brand-new device.
 */
export async function launchBrowser(opts: LaunchOptions): Promise<BrowserContext> {
  if ((opts.bank == null) === (opts.profileDir == null)) throw new Error("launchBrowser: name exactly one of bank and profileDir");
  const profileDir = ensureDir(opts.profileDir ?? resolveBrowserProfileDir(opts.bank!));
  await endLeftoverProfileHolders(profileDir);
  disablePasswordManager(profileDir);
  log(`Chrome profile: ${profileDir}`);
  if (opts.background) log("background mode — window parked off-screen");
  const releaseDisplay = keepDisplayAwake();
  const engine = opts.engine ?? "playwright";
  const common = {
    channel: "chrome",
    headless: opts.headless,
    ignoreDefaultArgs: ["--enable-automation"],
    // Playwright disables Chromium's sandbox by default, which both weakens a browser that signs
    // into a bank and raises "You are using an unsupported command-line flag: --no-sandbox".
    chromiumSandbox: true,
    slowMo: opts.slowMoMs,
    acceptDownloads: true,
  };
  // No flag Chrome considers "unsupported" — each one raises an infobar that is itself a tell.
  const args = [...COMMON_ARGS, ...(opts.background ? OFF_SCREEN_ARGS : [])];
  let context: BrowserContext;
  if (engine === "patchright") {
    log("browser driver: patchright (experiment)");
    // Patchright's advice: no viewport, locale or timezone emulation (each is a CDP override a page
    // can notice); the machine's own zone is Santiago, and the window size is a plain switch.
    // Its context type is its own copy of Playwright's; the API is the same.
    context = (await patchrightChromium.launchPersistentContext(profileDir, {
      ...common,
      args: [...args, ...PATCHRIGHT_WINDOW_ARGS],
      viewport: null,
    })) as unknown as BrowserContext;
  } else {
    context = await chromium.launchPersistentContext(profileDir, {
      ...common,
      args,
      viewport: { width: 1440, height: 900 },
      locale: "es-CL",
      timezoneId: "America/Santiago",
    });
  }
  context.on("close", releaseDisplay);
  // Patchright removes `navigator.webdriver` itself; redefining it would be a trace of its own.
  if (engine === "playwright") await context.addInitScript(HIDE_WEBDRIVER_INIT_SCRIPT);
  await context.addInitScript(CAPTURE_INLINE_DOWNLOADS_INIT_SCRIPT);
  return context;
}

export async function firstPage(context: BrowserContext): Promise<Page> {
  const existing = context.pages()[0];
  const page = existing ?? (await context.newPage());
  page.setDefaultTimeout(45_000);
  return page;
}
