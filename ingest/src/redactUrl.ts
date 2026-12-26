/**
 * The one way a URL reaches a log line, a file name or an error message.
 *
 * A path segment can be the person's own data: Santander's tax certificate address ends in base64
 * of `<rut>|<year>|…`, and its list call holds the RUT as a plain segment. So a segment is kept only
 * when it reads as a name (words, a version, a short year); anything else is replaced whole, with no
 * prefix or digest of it left. Query strings and other fragments than a `#/route` are dropped.
 *
 * `ingest/python/lider_trace.py` holds the same rule; `server/contracts/data/urlRedactionCases.json`
 * pins both.
 */
import { ENDPOINT } from "./santander/routes.js";

export const REDACTED_SEGMENT = "«id»";

const MAX_SEGMENT = 64;
const MAX_WORD = 32;
/** More digits than a year or a version: an account, a RUT, an id. */
const MAX_DIGITS = 4;
const NAME_WORD = /^(?:[A-Za-z]+\d{0,2}|\d{1,4})$/;

/** A word that is base64 of a printed number, which can consist of letters alone. */
function hidesDigits(word: string): boolean {
  if (word.length < 12) return false;
  const decoded = Buffer.from(word, "base64").toString("latin1");
  return /^[\x20-\x7e]+$/.test(decoded) && /\d{4}/.test(decoded);
}

function isName(segment: string): boolean {
  if (segment === "") return true;
  if (segment.length > MAX_SEGMENT || (segment.match(/\d/g)?.length ?? 0) > MAX_DIGITS) return false;
  // Leading and trailing separators are part of a name («_serverFn»).
  const words = segment.split(/[_.-]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => w.length <= MAX_WORD && NAME_WORD.test(w) && !hidesDigits(w));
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
  if (!p) return `${/^[A-Za-z][A-Za-z0-9+.-]*:/.exec(url)?.[0] ?? ""}${REDACTED_SEGMENT}`;
  return `${p.protocol}//${p.host}${p.path}${p.route}`;
}

/** Every http(s) URL inside a text, redacted. */
export function redactUrlsIn(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>«»`)\]\\]+/g, (match) => {
    const url = /^(.*?)([.,;:]*)$/s.exec(match)!;
    return `${redactUrl(url[1]!)}${url[2]}`;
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
