/**
 * What of an error may be said: only what the published source already says. An error's class and
 * stack are shown when the class is declared there and the files are there; its message is never
 * shown, but the sentence of the source it was built from is, with a gap for each value put in it. A
 * message no sentence explains is withheld.
 *
 * «Published» is what this checkout shares with `origin/main`: a file changed or added here is
 * left out, since a person may have written anything in it.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoStackFrames } from "nw-tracker-contracts";
import { triageFamilySpecOf } from "nw-tracker-contracts/requests/conditionFindings";
import { personalValueIn } from "./privacyCheck.js";
import { count, joined, line, listed, UNLISTED, writtenInCode, type Shown } from "./shown.js";

/** An error as stored or logged: nothing of it is shown but what {@link PublishedSource} says. */
export type RawError = { class: string; code: string | null; message: string; stack: string | null };

/** A sentence of the source: its fixed pieces, with a value between each two. */
type Sentence = readonly string[];

const GAP = "«…»";
/** Below this a sentence says nothing of the error («${a}: ${b}»). */
const MIN_FIXED_LETTERS = 12;
const MAX_FRAMES = 6;

/** Classes of the languages and libraries, and the messages of their engines. */
const LIBRARY_CLASSES = [
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError", "DOMException", "AbortError",
  "TimeoutError", "NonError", "SqliteError", "ZodError", "AssertionError", "ImapFlowError",
  "ArithmeticError", "AttributeError", "CalledProcessError", "FileExistsError", "FileNotFoundError", "ImportError", "IndexError", "JSONDecodeError", "KeyError",
  "ModuleNotFoundError", "NotImplementedError", "OSError", "PermissionError", "RuntimeError", "TimeoutExpired", "UnboundLocalError", "UnicodeDecodeError", "ValueError", "ZeroDivisionError",
];
const LIBRARY_SENTENCES: readonly Sentence[] = [
  ["database is locked"], ["database disk image is malformed"], ["file is not a database"], ["attempt to write a readonly database"], ["database or disk is full"],
  ["FOREIGN KEY constraint failed"], ["UNIQUE constraint failed: ", ""], ["NOT NULL constraint failed: ", ""], ["CHECK constraint failed: ", ""],
  ["no such table: ", ""], ["no such column: ", ""], ["duplicate column name: ", ""],
  ["Cannot read properties of undefined (reading ", ")"], ["Cannot read properties of null (reading ", ")"], ["", " is not a function"], ["", " is not iterable"], ["", " is not defined"],
  ["Maximum call stack size exceeded"], ["Unexpected end of JSON input"], ["Cannot find module ", ""], ["Cannot find package ", ""],
  ["listen EADDRINUSE: address already in use ", ""], ["connect ECONNREFUSED ", ""], ["ENOENT: no such file or directory, ", ""], ["EACCES: permission denied, ", ""], ["getaddrinfo ENOTFOUND ", ""],
  ["page.goto: Timeout ", "ms exceeded.", ""], ["No module named ", ""], ["Python was not found", ""],
];
const SQLITE_CODES = ["ERROR", "BUSY", "BUSY_SNAPSHOT", "LOCKED", "READONLY", "IOERR", "CORRUPT", "FULL", "CANTOPEN", "SCHEMA", "MISMATCH", "MISUSE", "NOTADB", "CONSTRAINT", "CONSTRAINT_CHECK", "CONSTRAINT_FOREIGNKEY", "CONSTRAINT_NOTNULL", "CONSTRAINT_PRIMARYKEY", "CONSTRAINT_TRIGGER", "CONSTRAINT_UNIQUE"];
const LIBRARY_CODES = [
  ...Object.keys(os.constants.errno),
  ...SQLITE_CODES.map((c) => `SQLITE_${c}`),
  "ENOTFOUND", "EAI_AGAIN", "ERR_SQLITE_ERROR", "ERR_MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE", "ERR_INVALID_URL", "ERR_HTTP_HEADERS_SENT", "ERR_OUT_OF_RANGE",
  "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "MODULE_NOT_FOUND", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
];

const SOURCE_DIRS = /^(?:server\/(?:src|scripts|contracts\/src)|ingest\/(?:src|python)|client\/src)\/.+\.(?:ts|tsx|py)$/;
const TEST_FILE = /\.test\.tsx?$|_test\.py$|\/test\//;

// -- Reading a sentence off the source ----------------------------------------------------------

/** Past a quoted text, a template or a bracketed group that starts at `i`; one character for anything else. */
function skipOne(src: string, i: number): number {
  const c = src[i] ?? "";
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < src.length; j++) if (src[j] === "\\") j++;
      else if (src[j] === c) return j + 1;
    return src.length;
  }
  if (c === "`") return templateAt(src, i).end;
  const close = { "(": ")", "[": "]", "{": "}" }[c];
  if (close === undefined) return i + 1;
  let j = i + 1;
  while (j < src.length && src[j] !== close) j = skipOne(src, j);
  return j + 1;
}

const unescaped = (text: string): string => text.replace(/\\n/g, "\n").replace(/\\(.)/g, "$1");

function templateAt(src: string, start: number): { pieces: string[]; end: number } {
  const pieces = [""];
  let i = start + 1;
  while (i < src.length && src[i] !== "`") {
    if (src[i] === "$" && src[i + 1] === "{") {
      pieces.push("");
      i = skipOne(src, i + 1);
      continue;
    }
    const width = src[i] === "\\" ? 2 : 1;
    pieces[pieces.length - 1] += unescaped(src.slice(i, i + width));
    i += width;
  }
  return { pieces, end: i + 1 };
}

/** The text that starts at `i`: quoted texts and templates, joined by `+` with each other or with a value. */
function sentenceAt(src: string, start: number): Sentence {
  const pieces = [""];
  /** Two values with nothing written between them are one gap. */
  const gap = (): void => void (pieces.length > 1 && pieces.at(-1) === "" ? undefined : pieces.push(""));
  let i = start;
  for (;;) {
    while (/\s/.test(src[i] ?? "")) i++;
    const c = src[i];
    if (c === "`") {
      const { pieces: [first = "", ...rest], end } = templateAt(src, i);
      pieces[pieces.length - 1] += first;
      pieces.push(...rest);
      i = end;
    } else if (c === '"' || c === "'") {
      const end = skipOne(src, i);
      pieces[pieces.length - 1] += unescaped(src.slice(i + 1, end - 1));
      i = end;
    } else gap();
    // Whatever else is part of this operand («.join(", ")») makes it a value.
    const operandEnd = i;
    while (i < src.length && !/[+,;)]/.test(src[i] ?? "")) i = skipOne(src, i);
    if (src.slice(operandEnd, i).trim() !== "") gap();
    if (src[i] !== "+") return pieces;
    i++;
  }
}

const THROWN = /\b(?:new [A-Z]\w*(?:Error|Conflict)|super)\(/g;
/** The message may follow other arguments (`ClassifiedStepError`). */
const ARGUMENTS_LOOKED_AT = 3;

function* sentencesOf(src: string, python: boolean): Generator<Sentence> {
  if (python) {
    for (const m of src.matchAll(/\braise \w+\(\s*(f?)"((?:[^"\\\n]|\\.)*)"\s*\)/g)) yield m[1] === "f" ? unescaped(m[2] ?? "").split(/\{[^}]*\}/) : [unescaped(m[2] ?? "")];
    return;
  }
  for (const m of src.matchAll(THROWN)) {
    let i = m.index + m[0].length;
    for (let argument = 0; argument < ARGUMENTS_LOOKED_AT; argument++) {
      while (/\s/.test(src[i] ?? "")) i++;
      if (/["'`]/.test(src[i] ?? "")) {
        yield sentenceAt(src, i);
        break;
      }
      while (i < src.length && !/[,;)]/.test(src[i] ?? "")) i = skipOne(src, i);
      if (src[i] !== ",") break;
      i++;
    }
  }
}

const lettersIn = (sentence: Sentence): number => sentence.join("").replace(/[^\p{L}]/gu, "").length;

/** Whether `message` is `sentence` with something in each gap. */
function builtFrom(sentence: Sentence, message: string): boolean {
  const first = sentence[0] ?? "";
  if (sentence.length === 1) return message === first;
  const last = sentence.at(-1) ?? "";
  if (!message.startsWith(first) || message.length < first.length + last.length || !message.endsWith(last)) return false;
  const end = message.length - last.length;
  let at = first.length;
  for (const piece of sentence.slice(1, -1)) {
    const found = message.indexOf(piece, at);
    if (found < 0 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}

// -- What may be said ---------------------------------------------------------------------------

export class PublishedSource {
  constructor(
    private readonly files: ReadonlySet<string>,
    private readonly classes: ReadonlySet<string>,
    private readonly sentences: readonly Sentence[],
    /** Quoted texts that name where an error happened: route patterns and `part:part` sites. */
    private readonly sites: ReadonlySet<string>
  ) {}

  /** Where git cannot say what is published: the libraries' classes, codes and messages alone. */
  static none(): PublishedSource {
    return PublishedSource.fromTexts(new Set(), []);
  }

  static fromTexts(files: ReadonlySet<string>, texts: readonly { file: string; text: string }[]): PublishedSource {
    const classes = new Set(LIBRARY_CLASSES);
    const sites = new Set<string>();
    const sentences = [...LIBRARY_SENTENCES];
    for (const { file, text } of texts) {
      for (const m of text.matchAll(/^\s*(?:export )?class (\w+)/gm)) classes.add(m[1] ?? "");
      for (const m of text.matchAll(/["'`](\/api\/[\w/:.*-]+|[a-z][\w-]*(?::[A-Za-z][\w-]*)+)["'`]/g)) sites.add(m[1] ?? "");
      for (const sentence of sentencesOf(text, file.endsWith(".py"))) {
        if (lettersIn(sentence) >= MIN_FIXED_LETTERS && personalValueIn(sentence.join(GAP)) === null) sentences.push(sentence);
      }
    }
    return new PublishedSource(files, classes, sentences, sites);
  }

  static read(repoRoot: string): PublishedSource {
    const git = (...args: string[]): string[] =>
      execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })
        .split("\n")
        .filter((l) => l !== "");
    // Against the working tree: a commit made here and an edit not committed both differ from it.
    const base = git("merge-base", "origin/main", "HEAD")[0] ?? "";
    const changed = new Set(git("diff", "--name-only", "--no-renames", base));
    const files = new Set(git("ls-tree", "-r", "--name-only", base));
    const read = [...files].filter((f) => SOURCE_DIRS.test(f) && !TEST_FILE.test(f) && !changed.has(f));
    return PublishedSource.fromTexts(files, read.map((file) => ({ file, text: fs.readFileSync(path.join(repoRoot, file), "utf8") })));
  }

  /** A file of the published repository, or that it is another one. */
  fileName(repoPath: string): Shown {
    return listed(repoPath, this.files.has(repoPath) ? [repoPath] : []);
  }

  errorName(error: Pick<RawError, "class" | "code">): Shown {
    const name = this.classes.has(error.class) ? writtenInCode(error.class) : line`an error of a class ${UNLISTED}`;
    return error.code === null ? name : line`${name} [${listed(error.code, LIBRARY_CODES)}]`;
  }

  /** The source's sentence `message` was built from, a gap for each value; the longest one that fits. */
  messageSentence(message: string): Shown {
    const fits = this.sentences.filter((s) => builtFrom(s, message)).sort((a, b) => lettersIn(b) - lettersIn(a))[0];
    return fits === undefined ? line`message withheld` : writtenInCode(fits.join(GAP).replace(/\s+/g, " ").trim());
  }

  /** The stack's frames in the published source, innermost first. */
  frames(stack: string | null, order: "innermost-first" | "innermost-last"): Shown {
    const frames = repoStackFrames(stack ?? "", (file) => this.files.has(file));
    if (order === "innermost-last") frames.reverse();
    if (frames.length === 0) return line`no frame in this repository`;
    return joined(frames.slice(0, MAX_FRAMES).map((f) => line`${writtenInCode(f.file)}:${count(f.line)}`), " < ");
  }

  /** Where the server says an error happened: a method and route pattern, a site of the code, or a condition's prefix. */
  siteName(site: string): Shown {
    const route = /^(GET|POST|PUT|PATCH|DELETE) (.+)$/.exec(site);
    if (route) return line`${listed(route[1] ?? null, ["GET", "POST", "PUT", "PATCH", "DELETE"])} ${listed(route[2] ?? null, this.sites)}`;
    if (this.sites.has(site)) return writtenInCode(site);
    const family = triageFamilySpecOf(site);
    return family === null ? UNLISTED : writtenInCode(family.prefix);
  }
}
