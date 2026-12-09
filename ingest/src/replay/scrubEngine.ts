/**
 * The engine of the capture scrubber (`scrubCapture.ts`): a table of key paths → what each leaf
 * is, a walk that keeps only the SHAPE of a capture and invents every value, row reduction to one
 * row per variant, and the leak check that compares the output with the source.
 *
 * Fail closed: a key the table does not name, an enum value off its allowlist and an amount or
 * date in a format the class does not know abort with the key path — never with the value, since
 * the source is real banking data. Nothing invented is a function of a real value: the format
 * family is read from a leaf (dot-grouped, decimal comma, padded width and sign character), the
 * number is drawn fresh; equal real identifiers map to equal synthetic ones by first-seen order.
 */

/** A seeded source of numbers in [0, 1). */
export type Rng = () => number;

/** mulberry32: small, fast and deterministic for one seed. */
export function seededRng(seed: number): Rng {
  if (!Number.isSafeInteger(seed)) throw new Error(`scrub seed must be an integer, got ${String(seed)}`);
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The capture holds something the table does not classify; the message names the path only. */
export class ScrubAbortError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`scrub aborted at ${path}: ${reason}`);
    this.name = "ScrubAbortError";
  }
}

/** The output still holds a value of the source; the message names the output paths only. */
export class ScrubLeakError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(`scrub output repeats source values at ${paths.join(", ")} (try another --seed if these are drawn values)`);
    this.name = "ScrubLeakError";
  }
}

export type DateFormat = "dmy" | "iso" | "isoTimeZ" | "isoTimeOffset";
/**
 * - `dotInt`: dot-grouped integer («29.408»), optional leading «-»;
 * - `decComma`: decimal comma, dots grouping the integer part («1.234,56», «9,9»);
 * - `padded`: digits with an optional trailing «+» / «-» («0000023270», «00000001414+»); the width is
 *   kept only when the source is zero-padded — an unpadded figure's digit count is its magnitude;
 * - `plainInt`: digits, no padding meaning («1250000»);
 * - `jsonInt`: a JSON integer.
 */
export type AmountFamily = "dotInt" | "decComma" | "padded" | "plainInt" | "jsonInt";
export type TemplateName = "usdTransactionsUrl" | "usdObservation" | "hhmm";

export type NodeClass =
  | { readonly k: "object" }
  /** An array whose every element is kept. */
  | { readonly k: "list" }
  /** An array of rows reduced to the first row of each variant, at most `cap`. */
  | { readonly k: "rows"; readonly cap: number }
  /** A string holding JSON, scrubbed with its own table (rooted at `$`). */
  | { readonly k: "json"; readonly table: Table }
  /** Omitted from the output with its whole subtree. */
  | { readonly k: "drop" }
  /** Must be null in the source. */
  | { readonly k: "null" }
  /** Kept verbatim only when on the list; any other value aborts. */
  | { readonly k: "enum"; readonly values: readonly string[] }
  | { readonly k: "enumNumber"; readonly values: readonly number[] }
  | { readonly k: "bool" }
  | { readonly k: "date"; readonly formats: readonly DateFormat[] }
  /**
   * A fresh amount in the leaf's family, never zero — unless `keepZero` (a decoder tells a zero
   * apart there: a zero close, a purchase that is no installment), where a zero stays zero.
   */
  | { readonly k: "amount"; readonly families: readonly AmountFamily[]; readonly keepZero?: true }
  /** Digit-shaped: every digit drawn, «#», «-» and spaces kept. `identity`: equal sources → equal outputs. */
  | { readonly k: "digits"; readonly identity?: string }
  /** A Chilean RUT: a fresh body with its valid check digit, in the source's punctuation. */
  | { readonly k: "rut" }
  /** A zero-padded count: zero stays zero, any other count is drawn (1–12). */
  | { readonly k: "counter" }
  /** A small JSON integer (an index): drawn in [0, max]. */
  | { readonly k: "int"; readonly max: number }
  /** Drawn from a fixed synthetic list. */
  | { readonly k: "pick"; readonly values: readonly string[] }
  | { readonly k: "merchant" }
  | { readonly k: "text" }
  | { readonly k: "template"; readonly name: TemplateName };

export type Table = Readonly<Record<string, NodeClass>>;

/** The synthetic window every date is drawn in. */
export const WINDOW_START = "2030-01-01";
const WINDOW_DAYS = 365;

/** Obviously fake merchant names (non-words, so the leak check sees them as nothing real). */
const MERCHANTS = ["ZZFAKE QWYNTO", "ZZFAKE FLURBEXA", "ZZFAKE VOXILAR SPA", "ZZFAKE MIRZOTANDO", "ZZFAKE PLEVRIK"] as const;
/** Exactly 15 characters: the class of a merchant the bank cut at 15. */
const MERCHANTS_15 = ["ZZFAKE QUANDRIX", "ZZFAKE BLORPTEX", "ZZFAKE TRAVINQO"] as const;
const FILLERS = ["ZZFILLER QWERTAX", "ZZFILLER BLORPEX", "ZZFILLER VONTRIQ"] as const;

const USD_TRANSACTIONS_URL = "https://bank.example/current-accounts/transactions";
const WIRE_OBSERVATION_PREFIX = "REC OR DE PAGO";
const CUOT_PREFIX = "CUOT:";
const OPER_PREFIX = "OPER:";

/** The fixed words templates write: never a leak, whatever the source holds. */
const TEMPLATE_TEXTS = [USD_TRANSACTIONS_URL, WIRE_OBSERVATION_PREFIX, `${CUOT_PREFIX} ${OPER_PREFIX}`];

/** Santander's «no date» (`santanderIsoDate` reads it as null): kept as it is. */
const NULL_DATE_SENTINEL = "0001-01-01";

const DROP: unique symbol = Symbol("drop");

export type ScrubContext = {
  readonly rng: Rng;
  /** identity name → source value (in memory only) → synthetic value. */
  readonly identities: Map<string, Map<string, string>>;
};

export function newScrubContext(rng: Rng): ScrubContext {
  return { rng, identities: new Map() };
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// --- drawing ---------------------------------------------------------------------------------

export function drawInt(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pickOne<T>(rng: Rng, values: readonly T[], where: string): T {
  const v = values[drawInt(rng, 0, values.length - 1)];
  if (v === undefined) throw new Error(`${where}: nothing to pick from`);
  return v;
}

function drawDigits(rng: Rng, n: number): string {
  let out = "";
  for (let i = 0; i < n; i++) out += String(drawInt(rng, 0, 9));
  return out;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DD` + `days`. */
export function addDays(iso: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error(`addDays: not an ISO day «${iso}»`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
}

export function drawDay(rng: Rng): string {
  return addDays(WINDOW_START, drawInt(rng, 0, WINDOW_DAYS - 1));
}

/** An ISO day rendered in `format`; the time formats draw a time of day. */
export function renderDate(rng: Rng, iso: string, format: DateFormat): string {
  const [y, mo, d] = iso.split("-");
  const time = `${pad2(drawInt(rng, 8, 21))}:${pad2(drawInt(rng, 0, 59))}:${pad2(drawInt(rng, 0, 59))}`;
  switch (format) {
    case "dmy":
      return `${d}/${mo}/${y}`;
    case "iso":
      return iso;
    case "isoTimeZ":
      return `${iso}T${time}.${String(drawInt(rng, 0, 999)).padStart(3, "0")}Z`;
    case "isoTimeOffset":
      return `${iso}T${time}-03:00`;
  }
}

const DATE_SHAPES: Record<DateFormat, RegExp> = {
  dmy: /^\d{2}\/\d{2}\/\d{4}$/,
  iso: /^\d{4}-\d{2}-\d{2}$/,
  isoTimeZ: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
  isoTimeOffset: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}:\d{2}$/,
};

/** The date format of a leaf, among the allowed ones; aborts on any other. */
export function dateFormatOf(value: string, formats: readonly DateFormat[], path: string): DateFormat {
  const f = formats.find((fmt) => DATE_SHAPES[fmt].test(value.trim()));
  if (!f) throw new ScrubAbortError(path, `not a date in ${formats.join(" / ")}`);
  return f;
}

/** «1234567» → «1.234.567». */
function groupDots(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

export type AmountShape =
  | { family: "dotInt"; negative: boolean; zero: boolean }
  | { family: "decComma"; negative: boolean; zero: boolean; decimals: number }
  /** `width` 0: the source was not zero-padded, so its length is no format. */
  | { family: "padded"; zero: boolean; width: number; sign: "" | "+" | "-" }
  | { family: "plainInt"; negative: boolean; zero: boolean }
  | { family: "jsonInt"; negative: boolean; zero: boolean };

/** A capture group the pattern guarantees once it matched. */
function group(m: RegExpExecArray, i: number, path: string): string {
  const g = m[i];
  if (g === undefined) throw new Error(`${path}: amount pattern lost group ${i}`);
  return g;
}

/**
 * The family (never the magnitude) of an amount leaf; aborts when no allowed family matches.
 * `zero` is read only with `keepZero`: elsewhere whether a real figure was zero is a value too.
 */
export function amountShapeOf(value: unknown, families: readonly AmountFamily[], path: string, keepZero = false): AmountShape {
  for (const family of families) {
    if (family === "jsonInt") {
      if (typeof value === "number" && Number.isInteger(value)) return { family, negative: value < 0, zero: keepZero && value === 0 };
      continue;
    }
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (family === "dotInt") {
      const m = /^(-?)(\d{1,3}(?:\.\d{3})*)$/.exec(text);
      if (m) return { family, negative: m[1] === "-", zero: keepZero && /^[0.]+$/.test(group(m, 2, path)) };
    } else if (family === "decComma") {
      const m = /^(-?)(\d{1,3}(?:\.\d{3})*|\d+),(\d+)$/.exec(text);
      if (m) {
        const decimals = group(m, 3, path);
        return { family, negative: m[1] === "-", zero: keepZero && /^[0.]+$/.test(`${group(m, 2, path)}${decimals}`), decimals: decimals.length };
      }
    } else if (family === "padded") {
      const m = /^(\d+)([+-]?)$/.exec(text);
      if (m) {
        const digits = group(m, 1, path);
        const sign = group(m, 2, path);
        if (sign !== "" && sign !== "+" && sign !== "-") throw new Error(`${path}: padded sign lost`);
        return { family, zero: keepZero && /^0+$/.test(digits), width: digits.startsWith("0") ? digits.length : 0, sign };
      }
    } else {
      const m = /^(-?)(\d+)$/.exec(text);
      if (m) return { family, negative: m[1] === "-", zero: keepZero && /^0+$/.test(group(m, 2, path)) };
    }
  }
  throw new ScrubAbortError(path, `not an amount in ${families.join(" / ")}`);
}

/** A padded amount: magnitude in the smallest unit, zero-padded to `width`, then the sign character. */
export function renderPadded(magnitude: number, width: number, sign: "" | "+" | "-"): string {
  return `${String(Math.abs(Math.round(magnitude))).padStart(width, "0")}${sign}`;
}

/** Units of 10^-decimals → «1.234,56». */
export function renderDecComma(units: number, decimals: number, negative: boolean): string {
  const abs = String(Math.abs(Math.round(units))).padStart(decimals + 1, "0");
  const intPart = abs.slice(0, abs.length - decimals);
  const frac = abs.slice(abs.length - decimals);
  return `${negative ? "-" : ""}${groupDots(intPart)}${decimals > 0 ? `,${frac}` : ""}`;
}

export function renderDotInt(n: number, negative: boolean): string {
  return `${negative ? "-" : ""}${groupDots(String(Math.abs(Math.round(n))))}`;
}

/** A fresh amount in the leaf's family; its magnitude is drawn, never read. */
export function drawAmount(rng: Rng, shape: AmountShape): string | number {
  switch (shape.family) {
    case "dotInt":
      return renderDotInt(shape.zero ? 0 : drawInt(rng, 1_000, 400_000), shape.negative);
    case "decComma":
      return renderDecComma(shape.zero ? 0 : drawInt(rng, 1, 90_000) * 10 ** Math.max(0, shape.decimals - 2), shape.decimals, shape.negative);
    case "padded": {
      // A padded figure keeps a leading zero, so a later read of the output sees the same width.
      const max = shape.width > 0 ? Math.min(10 ** Math.min(shape.width - 1, 15) - 1, 50_000_000) : 50_000_000;
      return renderPadded(shape.zero ? 0 : drawInt(rng, Math.min(100, max), max), shape.width, shape.sign);
    }
    case "plainInt":
      return `${shape.negative ? "-" : ""}${shape.zero ? "0" : String(drawInt(rng, 1_000, 3_000_000))}`;
    case "jsonInt":
      return shape.zero ? 0 : (shape.negative ? -1 : 1) * drawInt(rng, 1_000, 300_000);
  }
}

// --- merchants and text --------------------------------------------------------------------------

export type MerchantClass = "blank" | "cuotRef" | "len15" | "code4" | "plain";

export function merchantClassOf(value: string): MerchantClass {
  const t = value.trim();
  if (!t) return "blank";
  if (/^CUOT:\s*\d+\s*(?:OPER:\s*\d+)?$/i.test(t)) return "cuotRef";
  if (value.length === 15) return "len15";
  if (/\s\d{4}$/.test(t)) return "code4";
  return "plain";
}

export function drawMerchant(rng: Rng, cls: MerchantClass, blank: string): string {
  switch (cls) {
    case "blank":
      return blank;
    case "cuotRef":
      return `${CUOT_PREFIX} ${pad2(drawInt(rng, 1, 12))} ${OPER_PREFIX} ${drawDigits(rng, 6)}`;
    case "len15":
      return pickOne(rng, MERCHANTS_15, "merchant");
    case "code4":
      return `${pickOne(rng, MERCHANTS, "merchant")} ${drawDigits(rng, 4)}`;
    case "plain":
      return pickOne(rng, MERCHANTS, "merchant");
  }
}

export function drawFiller(rng: Rng): string {
  return pickOne(rng, FILLERS, "filler");
}

/** A RUT body with its mod-11 check digit, in the punctuation of `shapeOf`. */
function drawRut(rng: Rng, shapeOf: string): string {
  const body = String(drawInt(rng, 10_000_000, 25_999_999));
  let sum = 0;
  let factor = 2;
  for (let i = body.length - 1; i >= 0; i--) {
    sum += Number(body[i]) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const r = 11 - (sum % 11);
  const dv = r === 11 ? "0" : r === 10 ? "K" : String(r);
  const dotted = shapeOf.includes(".") ? groupDots(body) : body;
  return shapeOf.includes("-") ? `${dotted}-${dv}` : `${dotted}${dv}`;
}

// --- the walk --------------------------------------------------------------------------------

function classAt(table: Table, path: string, where: string): NodeClass {
  const cls = table[path];
  if (!cls) throw new ScrubAbortError(where, "key not in the table");
  return cls;
}

/** A row's variant: key set, null and blank leaves, enum values, amount families and signs, merchant class. */
function signature(table: Table, value: unknown, path: string, where: string): string {
  const cls = classAt(table, path, where);
  if (value === null) return "∅";
  switch (cls.k) {
    case "object": {
      if (!isRecord(value)) throw new ScrubAbortError(where, "not an object");
      return `{${Object.keys(value)
        .sort()
        .map((k) => `${k}=${signature(table, value[k], `${path}.${k}`, `${where}.${k}`)}`)
        .join(",")}}`;
    }
    case "list":
    case "rows": {
      if (!Array.isArray(value)) throw new ScrubAbortError(where, "not a list");
      return `[${[...new Set(value.map((v) => signature(table, v, `${path}[]`, `${where}[]`)))].sort().join("|")}]`;
    }
    case "enum":
    case "enumNumber":
    case "bool":
      return JSON.stringify(value);
    case "amount": {
      const s = amountShapeOf(value, cls.families, where, cls.keepZero === true);
      return JSON.stringify({ ...s, ...(s.family === "padded" ? { width: 0 } : {}) });
    }
    case "merchant":
      return typeof value === "string" ? merchantClassOf(value) : "?";
    case "counter":
      return typeof value === "string" && /^0+$/.test(value) ? "0" : "n";
    default:
      return typeof value === "string" && !value.trim() ? "blank" : "v";
  }
}

function reduceRows(table: Table, rows: unknown[], path: string, cap: number, where: string): unknown[] {
  const seen = new Set<string>();
  const kept: unknown[] = [];
  for (const row of rows) {
    const sig = signature(table, row, `${path}[]`, `${where}[]`);
    if (seen.has(sig)) continue;
    seen.add(sig);
    kept.push(row);
    if (kept.length >= cap) break;
  }
  return kept;
}

function identityValue(ctx: ScrubContext, identity: string, source: string, draw: () => string): string {
  const map = ctx.identities.get(identity) ?? new Map<string, string>();
  ctx.identities.set(identity, map);
  const known = map.get(source);
  if (known !== undefined) return known;
  const fresh = draw();
  map.set(source, fresh);
  return fresh;
}

function requireString(value: unknown, where: string, what: string): string {
  if (typeof value !== "string") throw new ScrubAbortError(where, `${what} is not a string`);
  return value;
}

function drawLeaf(ctx: ScrubContext, cls: NodeClass, value: unknown, where: string): unknown {
  const { rng } = ctx;
  switch (cls.k) {
    case "null":
      throw new ScrubAbortError(where, "expected null");
    case "enum":
      if (typeof value !== "string" || !cls.values.includes(value)) throw new ScrubAbortError(where, "value not on the allowlist");
      return value;
    case "enumNumber":
      if (typeof value !== "number" || !cls.values.includes(value)) throw new ScrubAbortError(where, "value not on the allowlist");
      return value;
    case "bool":
      if (typeof value !== "boolean") throw new ScrubAbortError(where, "not a boolean");
      return value;
    case "date": {
      const text = requireString(value, where, "date");
      if (!text.trim() || text.startsWith(NULL_DATE_SENTINEL)) return text;
      return renderDate(rng, drawDay(rng), dateFormatOf(text, cls.formats, where));
    }
    case "amount":
      return drawAmount(rng, amountShapeOf(value, cls.families, where, cls.keepZero === true));
    case "digits": {
      const text = requireString(value, where, "digits");
      if (!text.trim()) return text;
      if (!/^[\d#\- ]+$/.test(text)) throw new ScrubAbortError(where, "not digit-shaped");
      const draw = () => text.replace(/\d/g, () => String(drawInt(rng, 0, 9)));
      return cls.identity ? identityValue(ctx, cls.identity, text, draw) : draw();
    }
    case "rut": {
      const text = requireString(value, where, "RUT");
      if (!text.trim()) return text;
      if (!/^[\d.]+-?[\dkK]$/.test(text.trim())) throw new ScrubAbortError(where, "not RUT-shaped");
      return drawRut(rng, text);
    }
    case "counter": {
      const text = requireString(value, where, "counter");
      if (!/^\d+$/.test(text)) throw new ScrubAbortError(where, "not a zero-padded count");
      return /^0+$/.test(text) ? text : String(drawInt(rng, 1, 12)).padStart(text.length, "0");
    }
    case "int":
      if (typeof value !== "number" || !Number.isInteger(value)) throw new ScrubAbortError(where, "not an integer");
      return drawInt(rng, 0, cls.max);
    case "pick":
      requireString(value, where, "value");
      return pickOne(rng, cls.values, where);
    case "merchant": {
      const text = requireString(value, where, "merchant");
      return drawMerchant(rng, merchantClassOf(text), text.trim() ? "" : text);
    }
    case "text": {
      const text = requireString(value, where, "text");
      return text.trim() ? drawFiller(rng) : text;
    }
    case "template": {
      const text = requireString(value, where, "templated value");
      switch (cls.name) {
        case "usdTransactionsUrl":
          return USD_TRANSACTIONS_URL;
        case "hhmm":
          if (!/^\d{4}$/.test(text.trim())) throw new ScrubAbortError(where, "not HHMM");
          return `${pad2(drawInt(rng, 8, 21))}${pad2(drawInt(rng, 0, 59))}`;
        case "usdObservation":
          if (!text.trim()) return text;
          if (/^REC\s+OR\s+DE\s+PAGO\s+\d+$/i.test(text.trim())) return `${WIRE_OBSERVATION_PREFIX} ${drawDigits(rng, 12)}`;
          return drawFiller(rng);
      }
      break;
    }
    case "object":
    case "list":
    case "rows":
    case "json":
    case "drop":
      throw new Error(`${where}: ${cls.k} is not a leaf class`);
  }
  throw new Error(`${where}: unhandled class`);
}

/** Parse JSON text without letting the parser's message (which quotes the text) escape. */
export function parseJsonQuietly(text: string, where: string): unknown {
  try {
    // json-ok: a capture's shape is checked key by key by the scrub table that reads it
    return JSON.parse(text) as unknown;
  } catch {
    throw new ScrubAbortError(where, "not valid JSON");
  }
}

function walk(ctx: ScrubContext, table: Table, value: unknown, path: string, where: string): unknown {
  const cls = classAt(table, path, where);
  if (cls.k === "drop") return DROP;
  if (value === null) return null;
  switch (cls.k) {
    case "object": {
      if (!isRecord(value)) throw new ScrubAbortError(where, "not an object");
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const child = walk(ctx, table, v, `${path}.${k}`, `${where}.${k}`);
        if (child !== DROP) out[k] = child;
      }
      return out;
    }
    case "list":
    case "rows": {
      if (!Array.isArray(value)) throw new ScrubAbortError(where, "not a list");
      const rows = cls.k === "rows" ? reduceRows(table, value, path, cls.cap, where) : value;
      return rows.map((v) => walk(ctx, table, v, `${path}[]`, `${where}[]`));
    }
    case "json": {
      const parsed = parseJsonQuietly(requireString(value, where, "JSON text"), where);
      return JSON.stringify(walk(ctx, cls.table, parsed, "$", `${where}<json>`));
    }
    default:
      return drawLeaf(ctx, cls, value, where);
  }
}

/** Scrub `source` with `table`: every key classified, every value invented. */
export function scrubWithTable(ctx: ScrubContext, table: Table, source: unknown): unknown {
  return walk(ctx, table, source, "$", "$");
}

// --- the leak check ------------------------------------------------------------------------------

/** Maximal digit runs of 4+ and maximal words of 4+ letters, upper-cased. */
function tokensOf(text: string): string[] {
  // An all-zero run is padding or a zero kept as zero, never a value.
  const digits = (text.match(/\d{4,}/g) ?? []).filter((d) => !/^0+$/.test(d));
  const words = (text.match(/[A-Za-zÀ-ÿ]+/g) ?? []).filter((w) => w.length >= 4).map((w) => w.toUpperCase());
  return [...digits, ...words];
}

function leaves(value: unknown, path: string, out: { path: string; text: string }[]): void {
  if (typeof value === "string") out.push({ path, text: value });
  else if (typeof value === "number") out.push({ path, text: String(value) });
  else if (Array.isArray(value)) value.forEach((v, i) => leaves(v, `${path}[${i}]`, out));
  else if (isRecord(value)) for (const [k, v] of Object.entries(value)) leaves(v, `${path}.${k}`, out);
}

/** What the output may repeat from the source: allowlisted enum values and template words. */
export type LeakExemptions = { readonly values: ReadonlySet<string>; readonly tokens: ReadonlySet<string> };

/**
 * The exemptions of a set of tables: every enum value on them, the null-date sentinel, the
 * templates' fixed words and the tables' key names (a JSON-in-a-string body repeats its keys).
 */
export function exemptionsOf(tables: readonly Table[]): LeakExemptions {
  const values = new Set<string>([NULL_DATE_SENTINEL]);
  const keys: string[] = [];
  const collect = (t: Table) => {
    for (const [path, cls] of Object.entries(t)) {
      keys.push(...path.split(/[.[\]$]+/));
      if (cls.k === "enum") cls.values.forEach((v) => values.add(v));
      if (cls.k === "enumNumber") cls.values.forEach((v) => values.add(String(v)));
      if (cls.k === "json") collect(cls.table);
    }
  };
  tables.forEach(collect);
  const tokens = new Set<string>([...values, ...TEMPLATE_TEXTS, ...keys].flatMap(tokensOf));
  return { values, tokens };
}

/**
 * Output paths whose leaf repeats a source leaf (4+ characters) or carries a source token (a digit
 * run or word of 4+), outside the exemptions. Values are compared, never printed.
 */
export function findLeaks(source: unknown, output: unknown, exempt: LeakExemptions): string[] {
  const sourceLeaves: { path: string; text: string }[] = [];
  leaves(source, "$", sourceLeaves);
  const whole = new Set<string>();
  const tokens = new Set<string>();
  for (const { text } of sourceLeaves) {
    const t = text.trim().toUpperCase();
    if (t.length >= 4 && !/^[0.,+-]*$/.test(t)) whole.add(t);
    tokensOf(text).forEach((tok) => tokens.add(tok));
  }
  const outputLeaves: { path: string; text: string }[] = [];
  leaves(output, "$", outputLeaves);
  const leaked: string[] = [];
  for (const { path, text } of outputLeaves) {
    if (exempt.values.has(text)) continue;
    const t = text.trim().toUpperCase();
    const wholeHit = t.length >= 4 && whole.has(t);
    const tokenHit = tokensOf(text).some((tok) => tokens.has(tok) && !exempt.tokens.has(tok));
    if (wholeHit || tokenHit) leaked.push(path);
  }
  return leaked;
}

export function assertNoLeak(source: unknown, output: unknown, exempt: LeakExemptions): void {
  const leaked = findLeaks(source, output, exempt);
  if (leaked.length > 0) throw new ScrubLeakError(leaked);
}
