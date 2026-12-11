/**
 * The always-on trace of a scheduled portal read (docs/ingest-diagnostics-plan.md §5.4): AFP UNO,
 * the AFC and MetLife drive their read through one of these. It owns a `Recorder` that writes no
 * capture files (only the per-run trace under `cfraser/<site>-traces/<stamp>/`), attaches every
 * page the session opens, remembers which named stage is in progress, and finishes the trace once.
 *
 * Observation, never the job: nothing here throws into the read or waits without a bound (the trace
 * writer bounds its own frame and screenshot reads), and a failure message gains only the folder's
 * name.
 */
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { Recorder } from "./capture.js";
import type { BankName } from "./config.js";
import { log } from "./log.js";
import { resolveCfraserDir } from "./paths.js";

export type StageResult = { name: string; ok: boolean; detail: string };

const DETAIL_MAX = 160;

/**
 * A stage's detail for the summary: the first line, long figures masked (the summary never holds a
 * balance or an amount, and a bank's wording can quote one), cut short.
 */
export function stageDetail(text: string): string {
  const line = (text.split("\n")[0] ?? "").trim();
  return line.replace(/\d[\d.,]{4,}/g, "«n»").slice(0, DETAIL_MAX);
}

/** `message` with «(trace: <folder>)» at the end of its first line, once; unchanged without a folder. */
export function withTraceRef(message: string, ref: string | null): string {
  if (ref === null || message.includes(`trace: ${ref}`)) return message;
  const note = ` (trace: ${ref})`;
  const newline = message.indexOf("\n");
  return newline === -1 ? message + note : message.slice(0, newline) + note + message.slice(newline);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SiteRun {
  readonly recorder: Recorder;
  readonly stages: StageResult[] = [];
  private readonly secrets: string[];
  private readonly attached = new WeakSet<Page>();
  private context: BrowserContext | null = null;
  private open: string | null = null;
  private finished = false;

  constructor(readonly site: BankName, readonly stamp: string, secrets: readonly string[]) {
    this.secrets = [...secrets];
    this.recorder = new Recorder(false, stamp, site);
    this.recorder.redactSecrets(this.secrets);
  }

  /** The trace folder relative to `cfraser/` («metlife-traces/<stamp>»), or null when traces are off. */
  get ref(): string | null {
    const trace = this.recorder.trace;
    return trace ? path.relative(resolveCfraserDir(), trace.dir) : null;
  }

  /** A secret learned mid-run (a mailed code): redacted from everything recorded from now on. */
  addSecret(secret: string): void {
    this.secrets.push(secret);
    this.recorder.redactSecrets(this.secrets);
  }

  /** Log `page`'s requests and record its API answers; a page already attached is left alone. */
  attach(page: Page): void {
    if (this.attached.has(page)) return;
    this.attached.add(page);
    try {
      this.recorder.attach(page);
    } catch (err) {
      log(`trace could not attach a page (${errorText(err).split("\n")[0]})`);
    }
  }

  /** Attach every page the context has and every page it opens later (popups, a relaunch's first page). */
  attachContext(context: BrowserContext): void {
    this.context = context;
    for (const page of context.pages()) this.attach(page);
    context.on("page", (page) => this.attach(page));
  }

  /** The newest page still open, for a failure noticed away from the page that failed. */
  currentPage(): Page | null {
    return this.context?.pages().filter((p) => !p.isClosed()).at(-1) ?? null;
  }

  /** A named stage starts: the calls and requests that follow carry its name. */
  begin(stage: string): void {
    this.open = stage;
    this.recorder.currentStep = stage;
  }

  /**
   * A stage ends: its result is listed in the summary and, given a page, each frame's HTML is saved
   * (with a screenshot when `ok` is false). A stage that ends without what it expected is ended
   * `ok: false` even when the read goes on.
   */
  async end(page: Page | null, stage: string, ok: boolean, detail = ""): Promise<void> {
    if (this.open === stage) this.open = null;
    this.stages.push({ name: stage, ok, detail: stageDetail(detail) });
    if (page) await this.recorder.trace?.writeStepEnd(page, stage, ok);
  }

  /** A failure reached the read's boundary: the stage still open (if any) ends failed, on the newest page. */
  async failOpenStage(err: unknown): Promise<void> {
    const stage = this.open;
    if (stage === null) return;
    await this.end(this.currentPage(), stage, false, errorText(err));
  }

  /** Write the summary and the failed mark, once; a failed run logs where its folder is. */
  finish(ok: boolean, err?: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.recorder.trace?.finish({
      ok,
      stamp: this.stamp,
      ...(err === undefined ? {} : { error: stageDetail(errorText(err)) }),
      stages: this.stages,
    });
    const ref = this.ref;
    if (!ok && ref) log(`trace: ${ref}`);
  }

  /** `err` as an Error whose message names the trace folder, for the failure that reaches the step report. */
  describe(err: unknown): Error {
    const error = err instanceof Error ? err : new Error(String(err));
    error.message = withTraceRef(error.message, this.ref);
    return error;
  }
}
