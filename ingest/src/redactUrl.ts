/**
 * The one way a URL reaches a log line, a file name or an error message.
 *
 * A path segment can be the person's own data: Santander's tax certificate address ends in base64
 * of `<rut>|<year>|…`, and its list call holds the RUT as a plain segment. So a segment is kept only
 * when it reads as a name (pronounceable words, a version, a year); anything else is replaced whole,
 * with no prefix or digest of it left. Base64 can be letters alone, so letters are not enough: a word
 * is cut at its capitals and each piece must look like one ({@link isWord}). A name the rule refuses
 * costs a log some detail; an id it takes would leak. Query strings and other fragments than a
 * `#/route` are dropped.
 *
 * `ingest/python/lider_trace.py` holds the same rule; `server/contracts/data/urlRedactionCases.json`
 * pins both.
 */
import { ENDPOINT } from "./santander/routes.js";

export const REDACTED_SEGMENT = "«id»";

const MAX_SEGMENT = 64;
const MAX_WORD = 32;
const MAX_PIECE = 24;
/** More digits than a year or a version: an account, a RUT, an id. */
const MAX_DIGITS = 4;
/** Three printed digits in base64 («MTEx»); any run of five digits or more holds one, at every offset. */
const BASE64_DIGITS = /[MNO][DTjz][AEIMQUYcgk][w-z0-5]/;
/** Pieces of a camelCase word too short to be judged by their letters («estadoDeCuenta», «_serverFn»). */
const SHORT_PIECES: ReadonlySet<string> = new Set(["a", "by", "cc", "de", "el", "en", "fn", "id", "in", "is", "la", "of", "on", "to", "un", "y"]);

/** Whether a word reads as one: each piece between capitals has a vowel and no long run of consonants. */
function isWord(word: string): boolean {
  if (/^\d{1,4}$/.test(word)) return true;
  if (word.length > MAX_WORD || !/^[A-Za-z]+\d{0,2}$/.test(word) || BASE64_DIGITS.test(word)) return false;
  const letters = word.replace(/\d+$/, "");
  if (letters.length <= 4 && /^[A-Z]?[a-z]+$/.test(letters)) return true;
  const pieces = letters.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? [];
  if (pieces.length === 1 && /^[A-Z]{1,12}$/.test(letters)) return true;
  return pieces.every((piece) => {
    if (SHORT_PIECES.has(piece.toLowerCase())) return true;
    if (/^[A-Z]+$/.test(piece)) return piece.length <= 4 && piece.length > 1;
    return piece.length >= 3 && piece.length <= MAX_PIECE && /[aeiou]/i.test(piece) && !/[b-df-hj-np-tv-z]{5}/i.test(piece);
  });
}

function isName(segment: string): boolean {
  if (segment === "") return true;
  if (segment.length > MAX_SEGMENT || (segment.match(/\d/g)?.length ?? 0) > MAX_DIGITS) return false;
  // Leading and trailing separators are part of a name («_serverFn»).
  const words = segment.split(/[_.-]+/).filter(Boolean);
  return words.length > 0 && words.every(isWord);
}

export function redactPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => (isName(segment) ? segment : REDACTED_SEGMENT))
    .join("/");
}

/** `host` + the redacted path, or null for what is no http(s) URL. */
function parts(url: string): { protocol: string; host: string; path: string; route: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const hash = parsed.hash.split("?")[0] ?? "";
  // The parser percent-encodes «»; a path redacted once must stay as it is.
  const redact = (p: string) => redactPath(p.replaceAll("%C2%AB", "«").replaceAll("%C2%BB", "»"));
  return { protocol: parsed.protocol, host: parsed.host, path: redact(parsed.pathname), route: hash.startsWith("#/") ? `#${redact(hash.slice(1))}` : "" };
}

/** A URL as it may be printed. Anything that is no http(s) URL prints as its scheme alone. */
export function redactUrl(url: string): string {
  const p = parts(url);
  if (!p) return `${/^[A-Za-z][A-Za-z0-9+.-]*(?::|(?=%3A))/i.exec(url)?.[0] ?? ""}${REDACTED_SEGMENT}`;
  return `${p.protocol}//${p.host}${p.path}${p.route}`;
}

/**
 * An address inside a text. A URL may print `'`, `(`, `)`, `[`, `]` and a backtick as they are, so none
 * of them ends it: what follows one would be left in the text. `"`, `<`, `>` and `\` never appear in
 * one, so this is safe on JSON text too. An address inside another's query arrives percent-encoded.
 */
const URL_IN_TEXT = /(?:(?:https?|wss?):\/\/|https?%3A%2F%2F|\bdata:[\w.+-]+\/[\w.+-]+[;,])(?:«id»|[^\s"<>\\«»])*/gi;

/** Every address inside a text, redacted: a log line, an error message, a step's report. */
export function redactUrlsIn(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => {
    const url = match.replace(/[.,;:!?'`)\]}*|]+$/, "");
    return `${redactUrl(url)}${match.slice(url.length)}`;
  });
}

const SANTANDER_ENDPOINTS: ReadonlySet<string> = new Set(Object.values(ENDPOINT));

/** The fixed label of a request kind whose address says which it is, else null. */
function knownKind(url: string): string | null {
  const p = parts(url);
  if (!p) return null;
  const segments = p.path.split("/");
  const last = segments.at(-1)!;
  if (p.path.includes("/loan/document/") && last === REDACTED_SEGMENT) return "taxCertificateFile";
  return SANTANDER_ENDPOINTS.has(last) ? last : null;
}

/**
 * A request's name for a file or a tally: its kind, else its last path segment; where that one is
 * opaque, the name before it with «-id».
 */
export function urlLabel(url: string): string {
  const kind = knownKind(url);
  if (kind) return kind;
  const segments = (parts(url)?.path ?? "").split("/").filter(Boolean);
  const last = segments.at(-1);
  if (last !== undefined && last !== REDACTED_SEGMENT) return last;
  const named = segments.findLast((s) => s !== REDACTED_SEGMENT);
  return named ? `${named}-id` : "id";
}

/** What a log line says of a request: its kind, else host and redacted path. */
export function urlForLog(url: string): string {
  const p = parts(url);
  return knownKind(url) ?? (p ? `${p.host}${p.path}` : redactUrl(url));
}
