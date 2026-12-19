/**
 * Reads the text of the bank's «N cuotas sin interés en todo» promotion page (a port of the
 * watcher in `crfrsr-cronjobs`, `jobs/santander/parse.ts`; docs/history/santander-promos-calendar-plan.md §2).
 * Pure: the page's text and the day it was read in, nothing else.
 *
 * - The page is the promo when its text names «N cuotas sin interés» (the address already says
 *   «en todo»; N a number or a number word). No such text: `null`, a clean «no promo» read.
 * - A page that does not look like the bank's at all (a bot wall: under 500 characters of text, or
 *   no «santander») throws, and so does a promo with no validity date this parser reads. Both mean
 *   the bank changed something: they are never retried and never guessed around.
 * - A yearless date takes the year that puts it nearest the read day (last, this or next year).
 *   The watcher's «next year once 45 days past» turns a page that lingers for weeks with an ended
 *   promo («hasta el 11 de octubre») into a year-long phantom promo; nearest never does.
 * - A promo that already ended is still returned (this parser states what the page says);
 *   `promoEnded` is the step's rule for leaving it out.
 */
import { calendarDateIso, daysBetweenIso, decodeHtmlEntities, monthFromSpanishName } from "nw-tracker-contracts";

export class PromoParseError extends Error {}

export type SantanderPromo = {
  /** The heading as printed, e.g. «3 CUOTAS SIN INTERÉS EN TODO». */
  title: string;
  installments: number;
  /** `YYYY-MM-DD`, inclusive; null when the page states only its end. */
  valid_from: string | null;
  /** `YYYY-MM-DD`, inclusive. */
  valid_until: string;
  /** The validity sentence as printed. */
  raw_text: string;
};

/** The pages' text shorter than this is a wall, not the bank's page. */
const MIN_PAGE_TEXT_CHARS = 500;

/** Installment counts the bank may write out in words. */
const NUMBER_WORDS: Readonly<Record<string, number>> = {
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
};

const COUNT = `\\b(\\d+|${Object.keys(NUMBER_WORDS).join("|")})\\s*cuotas\\s+sin\\s+inter[eé]s(?:es)?`;
/** The promo's own wording: «N cuotas sin interés en todo / en todas tus compras / en todos tus pagos». */
const ALL_PURCHASES_PATTERN = new RegExp(`${COUNT}\\s+en\\s+(?:todo(?!s)|todas\\s+tus\\s+compras|todos\\s+tus\\s+pagos)`, "i");
/**
 * Any count of cuotas sin interés: read only when the page has no «en todo» wording, since a menu
 * or banner may name another offer («10 cuotas sin interés en educación») before the promo.
 */
const COUNT_PATTERN = new RegExp(COUNT, "i");

// «válido del 05 al 07 de octubre de 2026», «válida entre el 30 de septiembre y el 2 de octubre»,
// «válido del 30 de septiembre al 2 de octubre de 2026».
const RANGE =
  /v[aá]lid[oa]\s+(?:entre\s+)?(?:el\s+|los\s+d[ií]as\s+)?(?:del?\s+)?(\d{1,2})(?:\s+de\s+([a-záéíóúñ]+))?(?:\s+de\s+(\d{4}))?\s+(?:al?|y(?:\s+el)?|hasta(?:\s+el)?)\s+(\d{1,2})\s+de\s+([a-záéíóúñ]+)(?:\s+de\s+(\d{4}))?/i;
// «válido hasta el 31 de agosto de 2026».
const UNTIL = /v[aá]lid[oa]\s+hasta\s+el\s+(\d{1,2})\s+de\s+([a-záéíóúñ]+)(?:\s+de\s+(\d{4}))?/i;

const normalize = (s: string): string => s.replace(/\s+/g, " ").trim();

function countValue(raw: string): number {
  const n = NUMBER_WORDS[raw.toLowerCase()] ?? Number(raw);
  if (!Number.isInteger(n) || n < 2) throw new PromoParseError(`unreadable installment count «${raw}»`);
  return n;
}

function monthNumber(name: string, raw: string): number {
  const month = monthFromSpanishName(name);
  if (month == null) throw new PromoParseError(`unknown month «${name}» in «${raw}»`);
  return month;
}

function dayOf(year: number, month: number, day: number, raw: string): string {
  const ymd = calendarDateIso(year, month, day);
  if (ymd == null) throw new PromoParseError(`not a calendar day (${year}-${month}-${day}) in «${raw}»`);
  return ymd;
}

/** The year that puts `month`/`day` nearest `readDay`: last year's, this year's or next year's. */
export function nearestYear(month: number, day: number, readDay: string): number {
  const readYear = Number(readDay.slice(0, 4));
  let best: { year: number; distance: number } | null = null;
  for (const year of [readYear - 1, readYear, readYear + 1]) {
    const ymd = calendarDateIso(year, month, day);
    if (ymd == null) continue; // 29 February in a common year
    const distance = Math.abs(daysBetweenIso(readDay, ymd));
    if (best == null || distance < best.distance) best = { year, distance };
  }
  if (best == null) throw new PromoParseError(`no year for ${month}/${day}`);
  return best.year;
}

/** What the page says, from its text. `readDay`: the Chile day it was read (`YYYY-MM-DD`). */
export function parsePromoText(rawText: string, readDay: string): SantanderPromo | null {
  const text = normalize(rawText);
  if (text.length < MIN_PAGE_TEXT_CHARS || !/santander/i.test(text)) {
    throw new PromoParseError(`the promotion page does not look like the bank's (${text.length} characters of text): a bot wall or a changed page`);
  }
  const promo = text.match(ALL_PURCHASES_PATTERN) ?? text.match(COUNT_PATTERN);
  if (!promo) return null;
  const installments = countValue(promo[1]!);
  const title = normalize(promo[0]);

  const range = text.match(RANGE);
  if (range) {
    const raw = normalize(range[0]);
    const endMonth = monthNumber(range[5]!, raw);
    const endDay = Number(range[4]);
    const endYear = range[6] ? Number(range[6]) : nearestYear(endMonth, endDay, readDay);
    const startMonth = range[2] ? monthNumber(range[2], raw) : endMonth;
    // Counted back from the end: a start in a later month than the end is the year before.
    const startYear = range[3] ? Number(range[3]) : startMonth > endMonth ? endYear - 1 : endYear;
    const valid_from = dayOf(startYear, startMonth, Number(range[1]), raw);
    const valid_until = dayOf(endYear, endMonth, endDay, raw);
    if (valid_from > valid_until) throw new PromoParseError(`start after end in «${raw}»`);
    return { title, installments, valid_from, valid_until, raw_text: raw };
  }

  const until = text.match(UNTIL);
  if (until) {
    const raw = normalize(until[0]);
    const month = monthNumber(until[2]!, raw);
    const day = Number(until[1]);
    const year = until[3] ? Number(until[3]) : nearestYear(month, day, readDay);
    return { title, installments, valid_from: null, valid_until: dayOf(year, month, day, raw), raw_text: raw };
  }

  throw new PromoParseError(`the page names «${title}» but no validity date this parser reads`);
}

/** Whether the promo's last day is before the read day (a lingering page: not a promo). */
export function promoEnded(promo: Pick<SantanderPromo, "valid_until">, readDay: string): boolean {
  return promo.valid_until < readDay;
}

const ACCENT_ENTITIES: Readonly<Record<string, string>> = {
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", uuml: "ü",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ntilde: "Ñ", iexcl: "¡", iquest: "¿",
};

/**
 * The text of a page's body: scripts, styles and `noscript` dropped, every tag replaced by a space
 * (so a heading never glues to the navigation before it: the patterns start at a word boundary)
 * and the character references decoded.
 */
export function pageText(html: string): string {
  const body = /<body[\s>][\s\S]*$/i.exec(html)?.[0] ?? html;
  const stripped = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&([A-Za-z]+);/g, (whole, name: string) => ACCENT_ENTITIES[name] ?? whole);
  return normalize(decodeHtmlEntities(stripped));
}

/** {@link parsePromoText} over a page's HTML. */
export function parsePromoPage(html: string, readDay: string): SantanderPromo | null {
  return parsePromoText(pageText(html), readDay);
}
