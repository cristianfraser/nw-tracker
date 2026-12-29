/** The part of a stack that is this repository's own code, read off its text. */

export type RepoStackFrame = {
  /** Relative to the repository, `server/src/x.ts`. */
  file: string;
  line: number;
  /** The function, where the stack names it. */
  fn: string | null;
};

const REPO_TOP_DIRS = ["server", "ingest", "client"] as const;

/** A frame of a V8 stack: the function (when named) and the location, `<path>:<line>:<column>`. */
const V8_FRAME = /^\s*at\s+(?:(.+?)\s+\()?(?:file:\/\/)?([^\s()]+):(\d+):\d+\)?\s*$/;
/** A frame of a Python traceback. */
const PYTHON_FRAME = /^\s*File "([^"]+)", line (\d+)(?:, in (.+?))?\s*$/;

/**
 * The stack's frames in this repository, in the order it prints them, each once: a frame's path is cut
 * at the first `server/`, `ingest/` or `client/` segment from which `exists` knows the file (the stack
 * was written by another checkout of the repo). Dependencies (`node_modules`) and Node's own frames
 * are left out. One language is read at a time: a V8 error's message may quote a Python traceback.
 */
export function repoStackFrames(stack: string, exists: (repoPath: string) => boolean, language: "v8" | "python" = "v8"): RepoStackFrame[] {
  const out = new Map<string, RepoStackFrame>();
  for (const text of stack.split("\n")) {
    const v8 = language === "v8" ? V8_FRAME.exec(text) : null;
    const python = language === "python" ? PYTHON_FRAME.exec(text) : null;
    const [fn, location, line] = v8 ? [v8[1], v8[2], v8[3]] : python ? [python[3], python[1], python[2]] : [];
    if (location === undefined || line === undefined || location.includes("/node_modules/")) continue;
    const parts = location.split("/");
    const file = parts
      .map((part, i) => ((REPO_TOP_DIRS as readonly string[]).includes(part) ? parts.slice(i).join("/") : null))
      .find((candidate) => candidate !== null && exists(candidate));
    if (file == null) continue;
    const id = `${file}:${line}`;
    if (!out.has(id)) out.set(id, { file, line: Number(line), fn: fn?.replace(/^async\s+/, "") ?? null });
  }
  return [...out.values()];
}
