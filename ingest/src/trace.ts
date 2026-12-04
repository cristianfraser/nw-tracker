/**
 * Step context and always-on traces for every browser scraper (docs/ingest-diagnostics-plan.md §3).
 *
 * - {@link StepContext}: a stack of frames (`card ·0001`, `currency USD`) held on the recorder and
 *   passed explicitly — never AsyncLocalStorage, which the session keep-alive timer would inherit.
 *   A throw inside `run` is stamped with the context at the throw, so the step boundary can append
 *   it to the error, the diagnostics and the step's problems.
 * - {@link TraceWriter}: every recorded call and each step's frame HTML, gzipped, under
 *   `cfraser/<site>-traces/<stamp>/`. The folder is built from the `cfraser/` root and any other
 *   path is refused; `cfraser/` is gitignored whole. Traces hold real bank data: never committed,
 *   never a fixture as they are, never in the second backup copy.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { resolveCfraserDir } from "./paths.js";
import { log } from "./log.js";

// ── step context ──────────────────────────────────────────────────────────────────────────────────

export type ContextFrame = Readonly<Record<string, string | number>>;

const CONTEXT_OF = Symbol.for("nw-tracker.stepContext");

export class StepContext {
  private readonly frames: ContextFrame[] = [];

  /** «card ·0001 › currency USD» — the frames' values in push order, `key value`. */
  describe(): string {
    return this.frames.map((f) => Object.entries(f).map(([k, v]) => `${k} ${v}`).join(" ")).join(" › ");
  }

  /** Run `fn` with `frame` pushed; a throw is stamped with the context at that point, then rethrown. */
  async run<T>(frame: ContextFrame, fn: () => Promise<T>): Promise<T> {
    this.frames.push(frame);
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Error && !(CONTEXT_OF in err)) Object.defineProperty(err, CONTEXT_OF, { value: this.describe() });
      throw err;
    } finally {
      this.frames.pop();
    }
  }
}

/** The context an error was thrown in (stamped by {@link StepContext.run}), or ''. */
export function contextOfError(err: unknown): string {
  return err instanceof Error ? ((err as unknown as Record<symbol, string>)[CONTEXT_OF] ?? "") : "";
}

/** The error's message with its context appended once: «backend returned 16 [card ·0001 › currency USD]». */
export function withErrorContext(message: string, err: unknown): string {
  const context = contextOfError(err);
  return context && !message.includes(`[${context}]`) ? `${message} [${context}]` : message;
}

// ── redaction ─────────────────────────────────────────────────────────────────────────────────────

/** Bearer-token-shaped strings (a gateway has quoted the token in an error answer) and JWTs. */
export function maskTokens(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer «token»")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "«token»")
    // A JSON value under a token-named key, whatever its shape (`"access_token": "…"`).
    .replace(/("(?:[A-Za-z_]*token|authorization|bearer|api[_-]?key|client[_-]?secret)"\s*:\s*)"[^"]*"/gi, '$1"«token»"');
}

/** A page's HTML without script contents and password-field values, tokens masked. */
export function sanitizeHtml(html: string): string {
  return maskTokens(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "<script>«dropped»</script>")
      .replace(/(<input\b[^>]*\btype\s*=\s*["']?password["']?[^>]*?)\bvalue\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "$1value=\"«redacted»\"")
  );
}

// ── the writer ────────────────────────────────────────────────────────────────────────────────────

/** Successful runs' traces are kept this long, failed runs' longer. */
export const TRACE_KEEP_DAYS = { ok: 7, failed: 60 } as const;
const FAILED_MARK = "FAILED";

/** Throws unless `target` is inside the personal-data root — the only place a trace may be written. */
export function assertInsideCfraser(target: string): string {
  const root = path.resolve(resolveCfraserDir());
  const resolved = path.resolve(target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`trace path ${resolved} is outside ${root}: refusing to write`);
  }
  return resolved;
}

export function traceRoot(site: string): string {
  return assertInsideCfraser(path.join(resolveCfraserDir(), `${site}-traces`));
}

/** Structural slice of a Playwright page: what the trace reads, so tests need no browser. */
export type TracePage = {
  frames(): { url(): string; content(): Promise<string> }[];
  screenshot(opts: { path: string; fullPage: boolean; timeout: number }): Promise<unknown>;
};

export class TraceWriter {
  private seq = 0;
  readonly dir: string;

  constructor(readonly site: string, stamp: string) {
    this.dir = assertInsideCfraser(path.join(traceRoot(site), stamp));
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private put(name: string, text: string | Buffer): string {
    this.seq += 1;
    const file = path.join(this.dir, `${String(this.seq).padStart(4, "0")}-${name}`);
    fs.writeFileSync(file, zlib.gzipSync(text));
    return file;
  }

  /** Every recorded call, with the step and context it was made in (observation: never throws). */
  writeCall(call: unknown, label: string, step: string | null, context: string): void {
    try {
      this.put(`${label}.json.gz`, maskTokens(JSON.stringify({ step, context: context || null, call }, null, 1)));
    } catch (err) {
      log(`trace skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }

  /** Each frame's HTML at the end of a step (Santander's login is an iframe, its pages carry two bodies). */
  async writeStepEnd(page: TracePage, step: string, ok: boolean): Promise<void> {
    try {
      const frames = page.frames();
      for (const [i, frame] of frames.entries()) {
        const html = await frame.content().catch(() => null);
        if (html != null) this.put(`${step}-${ok ? "end" : "FAILED"}-frame${i}.html.gz`, sanitizeHtml(html));
      }
      if (!ok) {
        this.seq += 1;
        await page.screenshot({ path: path.join(this.dir, `${String(this.seq).padStart(4, "0")}-${step}-FAILED.png`), fullPage: true, timeout: 10_000 });
      }
    } catch (err) {
      log(`trace of step ${step} skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }

  /** The run's summary and, for a failed run, the mark that keeps the folder for the longer retention. */
  finish(summary: { ok: boolean } & Record<string, unknown>): void {
    try {
      if (!summary.ok) fs.writeFileSync(path.join(this.dir, FAILED_MARK), "");
      fs.writeFileSync(path.join(this.dir, "summary.json"), JSON.stringify({ ...summary, files: fs.readdirSync(this.dir).length }, null, 2));
    } catch (err) {
      log(`trace summary skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }
}

/** Remove trace folders past their retention (successful 7 days, failed 60). Returns the removed names. */
export function pruneTraces(site: string, now = Date.now()): string[] {
  const root = traceRoot(site);
  if (!fs.existsSync(root)) return [];
  const removed: string[] = [];
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) continue;
      const days = fs.existsSync(path.join(dir, FAILED_MARK)) ? TRACE_KEEP_DAYS.failed : TRACE_KEEP_DAYS.ok;
      if (now - stat.mtimeMs > days * 86_400_000) {
        fs.rmSync(assertInsideCfraser(dir), { recursive: true, force: true });
        removed.push(name);
      }
    } catch (err) {
      log(`trace prune skipped ${name} (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }
  return removed;
}

/** Traces are on unless a test run or `NW_TRACES=0` turns them off. */
export function tracesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NW_TRACES === "0") return false;
  return !env.VITEST;
}
