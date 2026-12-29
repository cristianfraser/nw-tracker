/** The errors in a log's text, equal ones counted together. Every other line is personal until proven otherwise and is not looked at. */
import type { RawError } from "./publishedSource.js";

export type LoggedError = RawError & { count: number; /** The day of the newest one, where its line is stamped. */ last: Date | null; python: boolean; /** The run step it was printed in, by its label. */ step: string | null };

const STAMP = /^\[(\d{4}-\d{2}-\d{2})[^\]]*\]\s*/;
/** «TypeError: …», «Error [ERR_X]: …», after whatever the line starts with. */
const HEADER = /(?:^|[\s:])([\w$]*(?:Error|Exception|Conflict|Expired))(?: ?\[([A-Z][A-Z0-9_]*)\])?(?:: ?(.*))?$/;
/** What a command prints of an error of which it keeps the message alone (`main.ts`, `santander/run.ts`). */
const MESSAGE_ALONE = /^(?:FAILED(?: [^:]+)?|✗ [^:]+): (.+)$/;
/** The runner's lines around a step's output (`runner/steps.ts`). */
const STEP_BEGINS = /^=== (.+?)(?: \((?:output|started; .+)\))?$/;
const STEP_ENDS = /^(?:--- ok|\*\*\* FAILED \(\d+\)|\*\*\* TIMED OUT): /;
const V8_FRAME = /^\s+at /;
const TRACEBACK = /Traceback \(most recent call last\):\s*$/;
/** An error printed whole goes on with its own fields after the last frame. */
const OBJECT_OPENS = / \{$/;
/** A message may take several lines before its first frame. */
const MESSAGE_LINES = 30;

export function errorsInLog(text: string): LoggedError[] {
  const lines = text.split("\n");
  const out = new Map<string, LoggedError>();
  let day: Date | null = null;
  let step: string | null = null;
  const add = (error: RawError, python: boolean): void => {
    const key = JSON.stringify([step, error.class, error.code, error.message.replace(/\d+/g, "#"), error.stack]);
    const known = out.get(key);
    // The newest last: a Map keeps the order of its insertions.
    out.delete(key);
    out.set(key, { ...error, python, step, count: (known?.count ?? 0) + 1, last: day ?? known?.last ?? null });
  };

  for (let i = 0; i < lines.length; i++) {
    const stamped = STAMP.exec(lines[i] ?? "");
    if (stamped) day = new Date(`${stamped[1]}T12:00:00Z`);
    const text = (lines[i] ?? "").replace(STAMP, "");

    if (STEP_BEGINS.test(text) || STEP_ENDS.test(text)) {
      step = STEP_BEGINS.exec(text)?.[1] ?? null;
      continue;
    }

    if (TRACEBACK.test(text)) {
      const from = i + 1;
      let end = from;
      while (end < lines.length && /^\s/.test(lines[end] ?? "")) end++;
      const raised = /^([\w.]+)(?:: (.*))?$/.exec(lines[end] ?? "");
      add({ class: raised?.[1]?.split(".").at(-1) ?? "", code: null, message: raised?.[2] ?? "", stack: lines.slice(from, end).join("\n") }, true);
      i = end;
      continue;
    }

    const header = HEADER.exec(text);
    if (V8_FRAME.test(text)) continue;
    if (!header) {
      const message = MESSAGE_ALONE.exec(text)?.[1];
      if (message !== undefined) add({ class: "", code: null, message, stack: null }, false);
      continue;
    }
    let frames = i + 1;
    while (frames < lines.length && frames <= i + MESSAGE_LINES && !V8_FRAME.test(lines[frames] ?? "") && !STAMP.test(lines[frames] ?? "")) frames++;
    const hasStack = V8_FRAME.test(lines[frames] ?? "");
    let end = frames;
    while (hasStack && V8_FRAME.test(lines[end] ?? "")) end++;
    const message = [header[3] ?? "", ...(hasStack ? lines.slice(i + 1, frames) : [])].join("\n");
    add({ class: header[1] ?? "", code: header[2] ?? null, message, stack: hasStack ? lines.slice(frames, end).join("\n").replace(OBJECT_OPENS, "") : null }, false);
    if (hasStack) i = end - 1;
  }
  return [...out.values()].reverse();
}
