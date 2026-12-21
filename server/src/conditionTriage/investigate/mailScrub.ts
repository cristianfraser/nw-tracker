/**
 * A broker mail's synthetic copy for a prepared template fix (docs/condition-triage-plan.md §2.6
 * for mail, §4.5): the same template, none of the data. The model that writes the new template
 * sees only this copy; the real mail stays with the worker, which checks the branch against it.
 *
 * Fail closed, like the capture scrubber (`ingest/src/replay/scrubEngine.ts`): a word is kept only
 * when it is on `MAIL_VOCABULARY` (the brokers' template words and common Spanish and English
 * words) and is not a ticker-shaped capital (`KEPT_CAPITALS` aside); every other word — a name, a
 * fund, a ticker, the greeting's name — becomes an invented word of the same case shape, equal words
 * alike by first-seen order. Nothing invented is a function of a real value (the seed and this code
 * are public, so a scaled figure could be divided back): every number is drawn fresh in its own
 * format (separators, decimals, padding, how many integer digits), dates as other valid dates, years
 * as other years, codes digit by digit. The template's arithmetic still holds: a money figure that
 * was the mail's shares × its price becomes the synthetic shares × the synthetic price; equal figures
 * stay equal. A zero is the template's and kept. Pure: no database, no file.
 */
import { foldAccents } from "nw-tracker-contracts";

export type MailText = { subject: string; snippet: string | null };

/** A seeded source of numbers in [0, 1) (mulberry32). */
function seededRng(seed: number): () => number {
  if (!Number.isSafeInteger(seed)) throw new Error(`mail scrub seed must be an integer, got ${String(seed)}`);
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MONTHS = "enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre january february march april may june july august september october november december";
const WEEKDAYS = "lunes martes miercoles jueves viernes sabado domingo monday tuesday wednesday thursday friday saturday sunday";

/**
 * The words a scrubbed mail keeps, accent-folded and lowercase: function words of both languages,
 * dates' words, and the vocabulary of Fintual's and Racional's templates (the money mails' labels).
 * A template word missing here becomes an invented word, and a fix written against it does not read
 * the real mail: nothing checks that before the fix is taken; after the deploy the condition stays
 * open (the next send still lists the mail). Add the word here, never a name.
 */
export const MAIL_VOCABULARY: ReadonlySet<string> = new Set(
  [
    // Spanish function words.
    "a al algo algun alguna alguno ante antes aqui asi aun cada como con cual cuando cuanto de del desde donde durante e el ella ellos en entre era es esa ese eso esta estan estas este esto estos fue fueron ha han has hay hasta he hemos la las le les lo los luego mas me menos mi mis muy nada ni no nos nuestra nuestras nuestro nuestros o otra otras otro otros para pero poco por porque pues que se sea segun ser si sin sobre solo son su sus tambien tan te ti tiene tienen tienes todo todos toda todas tu tus un una unas uno unos usted ustedes ya y yo",
    // English function words.
    "an and any are as at be been but by can do for from has have here if in is it its more new no not now of on one or our please that the their there this to us was we were what when which will with you your",
    // Dates and times.
    `${MONTHS} ${WEEKDAYS} dia dias mes meses ano anos hoy ayer manana semana semanas hora horas minutos fecha hrs am pm day days month year today`,
    // The brokers and their templates.
    "fintual racional hola gracias saludos equipo",
    "vendiste vendimos compraste compramos invertiste invertimos invertiremos reinvertimos recibiste recibimos recibiras retiraste retiramos retiro retiros retirar pediste pagamos pagaste depositaste depositamos deposito depositos agregaste cancelaste emitimos enviamos transferimos abonamos cobramos",
    "accion acciones cuota cuotas unidades cantidad precio precios promedio total totales comision comisiones monto montos comprado comprada compradas comprados vendido vendida vendidas vendidos",
    "dolar dolares peso pesos usd clp us billetera saldo saldos cuenta cuentas banco bancaria bancario transferencia transferencias abono cargo inversion inversiones invertir compra compras venta ventas orden ordenes operacion operaciones transaccion transacciones fondo fondos objetivo objetivos meta metas cartera portafolio portafolios stocks margin efectivo disponible disponibles ganancia ganancias rentabilidad interes intereses dividendo dividendos impuesto impuestos retencion retenido confirmacion confirmado confirmada certificado cartola boleta solicitud pendiente cancelada cancelado pago pagos enviado recibido quedara podria variar final valor neto bruto",
    "dudas duda responde respondenos correo ayudamos ayuda maquina hacer crecer patrimonio app aplicacion web ingresa revisa detalle detalles aqui ver mas informacion importante",
    "shares share price amount fee fees total net gross sold bought bought received paid order filled cash wallet dividend interest",
  ]
    .join(" ")
    .split(/\s+/)
    .filter((w) => w !== "")
);

const fold = (w: string): string => foldAccents(w).toLowerCase();

/** Capitals a template prints that are no ticker: every other word of 2–5 capitals is replaced, vocabulary or not («NOW», «IT» are tickers too). */
const KEPT_CAPITALS: ReadonlySet<string> = new Set(["USD", "CLP", "US"]);
const isTickerShaped = (w: string): boolean => /^[A-Z]{2,5}$/.test(w) && !KEPT_CAPITALS.has(w);
const keptWord = (w: string): boolean => MAIL_VOCABULARY.has(fold(w)) && !isTickerShaped(w);
const isMonth = (w: string): boolean => MONTHS.split(" ").includes(fold(w));

/** How a number is written: grouping and decimal marks, decimals, zero padding. */
type NumberFormat = { decimals: number; decimalMark: "," | "." | null; groupMark: "," | "." | null; padded: number | null };

function readFormat(raw: string): { value: number; format: NumberFormat } {
  const commas = (raw.match(/,/g) ?? []).length;
  const dots = (raw.match(/\./g) ?? []).length;
  let decimalMark: NumberFormat["decimalMark"] = null;
  if (commas > 0 && dots > 0) decimalMark = raw.lastIndexOf(",") > raw.lastIndexOf(".") ? "," : ".";
  else if (commas === 1 && !/,\d{3}$/.test(raw)) decimalMark = ",";
  else if (dots === 1 && !/\.\d{3}$/.test(raw)) decimalMark = ".";
  const groupMark: NumberFormat["groupMark"] =
    decimalMark === "," ? (dots > 0 ? "." : null) : decimalMark === "." ? (commas > 0 ? "," : null) : commas > 0 ? "," : dots > 0 ? "." : null;
  const [intPart = "", decPart = ""] = decimalMark == null ? [raw] : raw.split(decimalMark);
  const digitsInt = groupMark == null ? intPart : intPart.split(groupMark).join("");
  const value = Number(`${digitsInt}.${decPart === "" ? "0" : decPart}`);
  const padded = groupMark == null && decimalMark == null && raw.length > 1 && raw.startsWith("0") ? raw.length : null;
  return { value, format: { decimals: decPart.length, decimalMark, groupMark, padded } };
}

function writeFormat(value: number, f: NumberFormat): string {
  const fixed = value.toFixed(f.decimals);
  const [intPart = "0", decPart = ""] = fixed.split(".");
  const grouped = f.groupMark == null ? intPart : intPart.replace(/\B(?=(\d{3})+(?!\d))/g, f.groupMark);
  const out = f.decimalMark == null ? grouped : `${grouped}${f.decimalMark}${decPart}`;
  return f.padded != null ? out.padStart(f.padded, "0") : out;
}

type NumberRole = "shares" | "price" | "money" | "day" | "year" | "plain";

const SHARE_AFTER = /^\s*(?:acciones|cuotas|unidades|shares)\b/;
const SHARE_BEFORE = /(?:acciones|cuotas|unidades)(?:\s+(?:vendidas|compradas))*\s*$/;
const PRICE_BEFORE = /(?:precio|price)[^\d]{0,30}$/;
const MONEY_BEFORE = /(?:us\s?\$|usd|clp|\$)\s*$/;
const MONEY_AFTER = /^\s*(?:dolares|pesos|usd|clp)\b/;

function roleOf(before: string, after: string, raw: string): NumberRole {
  const b = fold(before.slice(-40));
  const a = fold(after.slice(0, 20));
  if (SHARE_AFTER.test(a) || SHARE_BEFORE.test(b)) return "shares";
  if (PRICE_BEFORE.test(b)) return "price";
  if (MONEY_BEFORE.test(b) || MONEY_AFTER.test(a)) return "money";
  const nextWord = /^\s*de\s+(\p{L}+)/u.exec(after)?.[1];
  if (/^\d{1,2}$/.test(raw) && nextWord != null && isMonth(nextWord)) return "day";
  if (/^(?:19|20)\d{2}$/.test(raw)) return "year";
  return "plain";
}

const CONSONANTS = "bcdfgklmnprstvz";
const VOWELS = "aeiou";

/** A mail's figures as written, by role: the first share count and price, the arithmetic a total is checked against. */
type MailArithmetic = { shares: number | null; price: number | null };

/** The scrubber's memory for one mail: equal source tokens become equal synthetic ones. */
class Scrubber {
  private readonly rng: () => number;
  private readonly memo = new Map<string, string>();
  private readonly used = new Set<string>();
  /** The synthetic share count and price, drawn at their first occurrence. */
  private synthetic: { shares: number | null; price: number | null } = { shares: null, price: null };

  constructor(
    seed: number,
    private readonly real: MailArithmetic
  ) {
    this.rng = seededRng(seed);
  }

  private int(lo: number, hi: number): number {
    return lo + Math.floor(this.rng() * (hi - lo + 1));
  }

  /** A token's synthetic copy, made once per source token: never the source itself, never another token's copy. */
  private remember(key: string, raw: string, make: () => string): string {
    const known = this.memo.get(key);
    if (known != null) return known;
    let out = make();
    for (let tries = 0; (this.used.has(out) || out === raw) && tries < 50; tries++) out = make();
    if (out === raw) throw new Error("mail scrub: could not draw a value other than the source's");
    this.memo.set(key, out);
    this.used.add(out);
    return out;
  }

  word(raw: string): string {
    if (keptWord(raw)) return raw;
    return this.remember(`w:${fold(raw)}`, raw, () => {
      const len = Math.max(3, Math.min(9, raw.length));
      let w = "";
      for (let i = 0; i < len; i++) w += i % 2 === 0 ? CONSONANTS[this.int(0, CONSONANTS.length - 1)] : VOWELS[this.int(0, VOWELS.length - 1)];
      const allCaps = raw.length > 1 && raw === raw.toUpperCase() && raw !== raw.toLowerCase();
      if (allCaps) return w.toUpperCase();
      return raw[0] != null && raw[0] !== raw[0].toLowerCase() ? w[0]?.toUpperCase() + w.slice(1) : w;
    });
  }

  /** A figure drawn fresh in `raw`'s format: as many integer digits, as many decimals; never zero. */
  private fresh(raw: string, format: NumberFormat): number {
    const intPart = raw.split(format.decimalMark ?? "\u0000")[0] ?? raw;
    const intDigits = intPart.replace(/\D/g, "").replace(/^0+/, "").length;
    const scale = 10 ** format.decimals;
    const lo = intDigits === 0 ? 1 : 10 ** (intDigits - 1) * scale;
    const hi = intDigits === 0 ? scale - 1 : 10 ** intDigits * scale - 1;
    return this.int(lo, Math.max(lo, hi)) / scale;
  }

  number(raw: string, role: NumberRole): string {
    // A zero (a commission of 0,00) is the template's, not the person's: kept.
    if (/^[0.,]+$/.test(raw)) return raw;
    return this.remember(`n:${role}:${raw}`, raw, () => {
      if (role === "day") return String(this.int(1, 28)).padStart(raw.length, "0");
      if (role === "year") return String(this.int(2031, 2036));
      if (role === "plain") return this.digits(raw);
      const { value, format } = readFormat(raw);
      if (role === "shares" || role === "price") {
        const drawn = this.fresh(raw, format);
        if (this.synthetic[role] == null) this.synthetic[role] = drawn;
        return writeFormat(drawn, format);
      }
      // Money: the mail's shares × price keeps being that product; any other amount is drawn fresh.
      const { shares, price } = this.real;
      if (shares != null && price != null && Math.abs(value - shares * price) <= 0.005 * value + 0.01) {
        return writeFormat(this.syntheticOf("shares") * this.syntheticOf("price"), format);
      }
      return writeFormat(this.fresh(raw, format), format);
    });
  }

  private syntheticOf(role: "shares" | "price"): number {
    const v = this.synthetic[role];
    if (v == null) throw new Error(`mail scrub: a total before its ${role} was drawn`);
    return v;
  }

  /** Digits drawn again where they stand; marks kept, a leading digit stays non-zero. */
  private digits(raw: string): string {
    let first = true;
    return raw.replace(/\d/g, (d) => {
      const out = first && d !== "0" ? this.int(1, 9) : this.int(0, 9);
      first = false;
      return String(out);
    });
  }

  date(raw: string): string {
    return this.remember(`d:${raw}`, raw, () =>
      raw.replace(/^(\d{1,4})([/-])(\d{1,2})\2(\d{1,4})$/, (_m, a: string, sep: string, b: string, c: string) => {
        const day = String(this.int(1, 28));
        const month = String(this.int(1, 12));
        const year = String(this.int(2031, 2036));
        const pad = (v: string, like: string) => (like.length >= 2 ? v.padStart(2, "0") : v);
        return a.length === 4 ? `${year}${sep}${pad(month, b)}${sep}${pad(day, c)}` : `${pad(day, a)}${sep}${pad(month, b)}${sep}${c.length === 2 ? year.slice(2) : year}`;
      })
    );
  }

  time(raw: string): string {
    return this.remember(`t:${raw}`, raw, () => raw.replace(/^\d{1,2}:\d{2}/, () => `${String(this.int(0, 23)).padStart(2, "0")}:${String(this.int(0, 59)).padStart(2, "0")}`));
  }
}

const TOKEN = /(\d{1,4}[/-]\d{1,2}[/-]\d{1,4})|(\d{1,2}:\d{2}(?::\d{2})?)|(\d[\d.,]*\d|\d)|([\p{L}\p{M}]+)/gu;

type Token = { kind: "date" | "time" | "number" | "word"; raw: string; role: NumberRole | null; start: number; end: number };

function tokens(text: string): Token[] {
  return [...text.matchAll(TOKEN)].map((m) => {
    const start = m.index;
    const end = start + m[0].length;
    if (m[1] != null) return { kind: "date", raw: m[0], role: null, start, end };
    if (m[2] != null) return { kind: "time", raw: m[0], role: null, start, end };
    if (m[3] != null) return { kind: "number", raw: m[0], role: roleOf(text.slice(0, start), text.slice(end), m[0]), start, end };
    return { kind: "word", raw: m[0], role: null, start, end };
  });
}

function scrubText(text: string, toks: readonly Token[], s: Scrubber): string {
  let out = "";
  let at = 0;
  for (const t of toks) {
    out += text.slice(at, t.start);
    out += t.kind === "date" ? s.date(t.raw) : t.kind === "time" ? s.time(t.raw) : t.kind === "number" ? s.number(t.raw, t.role ?? "plain") : s.word(t.raw);
    at = t.end;
  }
  return out + text.slice(at);
}

/** The mail's synthetic copy under `seed`: subject and preview share one memory, so a name or figure repeated across them stays one. */
export function scrubBrokerMail(real: MailText, seed: number): MailText {
  const subject = tokens(real.subject);
  const snippet = real.snippet == null ? null : tokens(real.snippet);
  const numbers = [...subject, ...(snippet ?? [])].filter((t) => t.kind === "number" && !/^[0.,]+$/.test(t.raw));
  const first = (role: NumberRole) => {
    const t = numbers.find((n) => n.role === role);
    return t == null ? null : readFormat(t.raw).value;
  };
  const s = new Scrubber(seed, { shares: first("shares"), price: first("price") });
  // The share count and price are drawn before any total that is their product.
  for (const t of numbers) if (t.role === "shares" || t.role === "price") s.number(t.raw, t.role);
  return { subject: scrubText(real.subject, subject, s), snippet: real.snippet == null || snippet == null ? null : scrubText(real.snippet, snippet, s) };
}

/** The words of a text a scrubbed copy must not keep (off the vocabulary, or ticker-shaped), accent-folded and lowercase. */
function personalWords(text: string): Set<string> {
  return new Set([...text.matchAll(/[\p{L}\p{M}]+/gu)].filter((m) => m[0].length >= 2 && !keptWord(m[0])).map((m) => fold(m[0])));
}

/** Every digit run of three or more in a text, marks removed. */
function digitRuns(text: string): Set<string> {
  return new Set([...text.matchAll(/\d[\d.,]*\d|\d/g)].map((m) => m[0].replace(/\D/g, "")).filter((d) => d.length >= 3 && /[1-9]/.test(d)));
}

/**
 * What of the real mail a scrubbed copy still holds, by kind only (the value stays out of the
 * report): a number of three digits or more (marks aside), a word no vocabulary keeps, or one of
 * `names` (the database's account, instrument and ticker names) that has such a word. Empty when clean.
 */
export function mailLeaks(real: MailText, scrubbed: MailText, names: readonly string[]): string[] {
  const realText = `${real.subject}\n${real.snippet ?? ""}`;
  const outText = `${scrubbed.subject}\n${scrubbed.snippet ?? ""}`;
  const hits = new Set<string>();
  const outDigits = digitRuns(outText);
  for (const d of digitRuns(realText)) if (outDigits.has(d)) hits.add("a number of the real mail");
  const outWords = new Set([...outText.matchAll(/[\p{L}\p{M}]+/gu)].map((m) => fold(m[0])));
  for (const w of personalWords(realText)) if (outWords.has(w)) hits.add("a word of the real mail");
  const foldedOut = fold(outText);
  for (const name of names) {
    if (personalWords(name).size === 0) continue;
    const escaped = fold(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?<![\\p{L}\\d])${escaped}(?![\\p{L}\\d])`, "u").test(foldedOut)) hits.add("an account, instrument or ticker name");
  }
  return [...hits];
}

/**
 * The real mail's values a prepared patch must not carry (`codeReview.ts` `privacyHits`): its
 * numbers of three digits or more as written and as digits, its words no vocabulary keeps, the
 * database names given. Texts are matched as substrings, so only words of four letters or more.
 */
export function mailPrivacyTerms(real: MailText, names: readonly string[]): { figures: string[]; days: string[]; ids: string[]; texts: string[]; symbols: string[] } {
  const text = `${real.subject}\n${real.snippet ?? ""}`;
  const figures = new Set<string>();
  for (const m of text.matchAll(/\d[\d.,]*\d|\d/g)) {
    const digits = m[0].replace(/\D/g, "");
    // A year (a footer's ©) says nothing of the person, and code is full of years.
    if (digits.length < 3 || !/[1-9]/.test(digits) || /^(?:19|20)\d{2}$/.test(m[0])) continue;
    figures.add(m[0]);
    figures.add(digits);
  }
  // Each word as written and accent-folded: the scan matches substrings and does not fold.
  const words = [...text.matchAll(/[\p{L}\p{M}]+/gu)]
    .filter((m) => m[0].length >= 4 && !keptWord(m[0]))
    .flatMap((m) => [m[0].toLowerCase(), fold(m[0])]);
  const symbols = [...text.matchAll(/\b[A-Z]{2,5}\b/g)].map((m) => m[0]).filter(isTickerShaped);
  const days = [...text.matchAll(/\d{1,4}[/-]\d{1,2}[/-]\d{1,4}/g)].map((m) => m[0]);
  return {
    figures: [...figures],
    days,
    ids: [],
    texts: [...new Set([...words, ...names.filter((n) => personalWords(n).size > 0)])],
    symbols: [...new Set(symbols)],
  };
}
