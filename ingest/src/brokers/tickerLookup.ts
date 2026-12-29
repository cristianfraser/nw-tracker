/**
 * What Yahoo's public pages state about the company or fund name of a trade mail that prints no ticker:
 * the US listings its symbol search finds for the name and, where one alone has that name, the
 * range that listing traded in on the trades' days. Facts only, sent with the mails
 * (`fund_name_lookups`): whether they settle the name is the server's to decide (`brokerFundNames.ts`).
 *
 * Yahoo's answers are kept as received (`cfraser/fund-name-readings/`, one file per lookup), as the
 * evidence of a ticker nobody was asked about. Read again from there (`stored`), a name takes its newest
 * file, and one with none is a failed lookup, never a guess.
 */
import crypto from "node:crypto";
import { brokerFundNameLookupSchema, FUND_NAME_LISTINGS_MAX, type BrokerFundNameLookup, type BrokerNotificationPlanRow, type BrokerNotificationsApplyDetails, type BrokerNotificationsPayload } from "nw-tracker-contracts";
import { listingsOfName } from "nw-tracker-contracts/formats/securityName";
import { z } from "zod";
import { safeFileLabel } from "../capture.js";
import { AnswerNotKeptError } from "../paths.js";
import { readThroughFile, type ReadingKind } from "../rawReadings.js";
import { listedTradesComing } from "./mailsWaiting.js";

type Answer = Extract<BrokerFundNameLookup["result"], { status: "answered" }>;
type Listing = Answer["listings"][number];

/** Yahoo's codes of the US venues: the exchanges (Nasdaq's tiers, NYSE, Arca, American, Cboe), then the over-the-counter tiers. */
const US_VENUES: Readonly<Record<string, Listing["venue"]>> = {
  NMS: "us_exchange", NGM: "us_exchange", NCM: "us_exchange", NYQ: "us_exchange", PCX: "us_exchange", ASE: "us_exchange", BTS: "us_exchange",
  PNK: "us_otc", OQB: "us_otc", OQX: "us_otc", OEM: "us_otc", OID: "us_otc",
};
const SECURITY_TYPES = new Set(["EQUITY", "ETF"]);
const QUOTES_ASKED = FUND_NAME_LISTINGS_MAX;
/**
 * The search returns 7 quotes at most, however many are asked for, and says nothing of the rest (asked for
 * 40 and for 100 on 2026-12-26): an answer of 7 may have left a listing out.
 */
const FULL_ANSWER = 7;

const quoteSchema = z.object({ symbol: z.string().min(1), quoteType: z.string().min(1), exchange: z.string().min(1), longname: z.string().optional(), shortname: z.string().optional() });
/** Of a company Yahoo does not quote (a private one), which has no symbol. Any other quote states all its parts, or the answer is not the one read here. */
const unquotedSchema = z.object({ isYahooFinance: z.literal(false) });
const searchSchema = z.object({ quotes: z.array(z.union([unquotedSchema, quoteSchema])) });

const pricesSchema = z.array(z.number().nullable());
const chartSchema = z.object({
  chart: z.object({
    result: z
      .array(
        z.object({
          meta: z.object({ symbol: z.string().optional(), currency: z.string().nullish(), exchangeTimezoneName: z.string() }),
          timestamp: z.array(z.number()).optional(),
          indicators: z.object({ quote: z.array(z.object({ low: pricesSchema.optional(), high: pricesSchema.optional() })) }),
          events: z.object({ splits: z.record(z.string(), z.object({ date: z.number(), numerator: z.number().positive(), denominator: z.number().positive() })).optional() }).optional(),
        })
      )
      .min(1),
  }),
});

/**
 * The US shares and funds of a search answer, and whether it can have left any out: it came full, or lists
 * one with no full name (the short one is cut) or, of a US symbol's shape, on a venue not known here.
 */
export function listingsFromSearch(body: unknown): Pick<Answer, "complete" | "listings"> {
  const { quotes } = searchSchema.parse(body);
  let complete = quotes.length < FULL_ANSWER;
  const listings = quotes.flatMap((q): Listing[] => {
    if (!("symbol" in q) || !SECURITY_TYPES.has(q.quoteType)) return [];
    const venue = US_VENUES[q.exchange];
    if (venue == null) {
      // Yahoo's symbols of other countries end in their exchange's «.XX».
      if (!q.symbol.includes(".")) complete = false;
      return [];
    }
    if (!q.longname?.trim()) complete = false;
    const names = [...new Set([q.longname, q.shortname].flatMap((n) => (n?.trim() ? [n.trim()] : [])))];
    return [{ symbol: q.symbol.toUpperCase(), names, exchange: q.exchange, venue }];
  });
  return { complete, listings };
}

/**
 * What a listing traded between on each of `days`, from a chart read from the first of them to now. Yahoo
 * states past prices divided by every split since, so each day's is multiplied back by the later ones:
 * the mail states the price of the day itself. A day with no bar is left out.
 */
export function tradedOnDays(symbol: string, body: unknown, days: readonly string[]): NonNullable<Answer["traded"]> {
  const [chart] = chartSchema.parse(body).chart.result;
  if (chart == null) throw new Error(`Yahoo's chart of ${symbol} is empty`);
  if (chart.meta.symbol != null && chart.meta.symbol.toUpperCase() !== symbol) throw new Error(`Yahoo answered the chart of ${chart.meta.symbol} for ${symbol}`);
  const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: chart.meta.exchangeTimezoneName, year: "numeric", month: "2-digit", day: "2-digit" });
  const ymd = (sec: number) => dayOf.format(new Date(sec * 1000));
  const splits = Object.values(chart.events?.splits ?? {}).map((s) => ({ day: ymd(s.date), ratio: s.numerator / s.denominator }));
  const quote = chart.indicators.quote[0];
  const traded = (chart.timestamp ?? []).flatMap((sec, i) => {
    const day = ymd(sec);
    const low = quote?.low?.[i];
    const high = quote?.high?.[i];
    if (!days.includes(day) || low == null || high == null) return [];
    const later = splits.filter((s) => s.day > day).reduce((product, s) => product * s.ratio, 1);
    return [{ day, low: low * later, high: high * later }];
  });
  return { symbol, currency: chart.meta.currency?.toLowerCase() ?? null, days: traded };
}

type ReadJson = (url: string) => Promise<unknown>;

const readYahoo: ReadJson = async (url) => {
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Yahoo answered HTTP ${res.status}`);
  return res.json();
};

/** Two names can be one label: the digest is the name's own. All are kept: a few kilobytes, and one or two for a new name. */
const lookupKind = (name: string): ReadingKind => ({
  source: "fund-name",
  kind: `${safeFileLabel(name)}-${crypto.createHash("sha1").update(name).digest("hex").slice(0, 8)}`,
  keep: "all",
});

/** Where the answers come from: Yahoo, or only the files of earlier lookups. */
export type LookupFrom = { stored: boolean; read?: ReadJson };

/** Looks one name up. A lookup that fails says so: the server says when it is due again. An answer that cannot be kept throws. */
export async function lookUpFundName(name: string, days: readonly string[], { stored, read = readYahoo }: LookupFrom = { stored: false }): Promise<BrokerFundNameLookup> {
  const started = new Date().toISOString();
  try {
    const answer = await readThroughFile(lookupKind(name), stored, async (ask): Promise<Answer> => {
      const found = listingsFromSearch(
        await ask("search", { name }, () => read(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(name)}&quotesCount=${QUOTES_ASKED}&newsCount=0&listsCount=0`))
      );
      const { exact, alike } = listingsOfName(name, found.listings);
      const only = found.complete && alike.length === 1 ? exact[0] : undefined;
      const first = [...days].sort()[0];
      let traded: Answer["traded"] = null;
      if (only != null && first != null) {
        const chart = await ask("chart", { symbol: only.symbol }, () => {
          const from = Date.parse(`${first}T00:00:00Z`) / 1000;
          const to = Math.ceil(Date.now() / 1000);
          return read(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(only.symbol)}?period1=${from}&period2=${to}&interval=1d&events=split`);
        });
        traded = tradedOnDays(only.symbol, chart, days);
      }
      return { status: "answered", ...found, traded };
    });
    if (answer === null) throw new Error("no earlier lookup of the name is kept");
    // Held to the kind here: an answer it does not take is a failed lookup, not a refused send of every mail.
    return brokerFundNameLookupSchema.parse({ name, looked_up_at: answer.read_at, result: answer.value });
  } catch (err) {
    if (err instanceof AnswerNotKeptError) throw err;
    return { name, looked_up_at: started, result: { status: "failed", error: (err instanceof Error ? err.message : String(err)).slice(0, 500) || "unknown error" } };
  }
}

/** The most names one import looks up, each two requests at most: the rest stay due, and the mails that wait are sent again. */
export const LOOKUPS_PER_IMPORT = 8;

/** The names a plan asks to have looked up, each with the days of its trades. */
export function fundNamesToLookUp(planned: readonly BrokerNotificationPlanRow[]): Map<string, string[]> {
  const days = new Map<string, string[]>();
  for (const r of planned) {
    if (!r.unknown_fund?.lookup_due) continue;
    days.set(r.unknown_fund.name, [...new Set([...(days.get(r.unknown_fund.name) ?? []), r.occurred_on])]);
  }
  return days;
}

type SendMails = (mails: BrokerNotificationsPayload) => Promise<BrokerNotificationsApplyDetails>;
export type SendWithLookups = (mails: BrokerNotificationsPayload, send: SendMails) => Promise<{ first: BrokerNotificationsApplyDetails; second: { details: BrokerNotificationsApplyDetails; lookups: BrokerFundNameLookup[] } | null }>;

/**
 * Sends the mails and, when the server's plan has names to look up, looks them up and sends the mails once
 * more with the answers. After a lookup that failed no other is made: the provider may be refusing them all.
 *
 * None is made while the broker's own list of trades is wanted and on its way (`listComing`): it states the very trade,
 * and a name a lookup had settled wrong would already be booked when it came.
 */
export async function sendAskingYahoo(
  mails: BrokerNotificationsPayload,
  send: SendMails,
  lookUp: (name: string, days: readonly string[]) => Promise<BrokerFundNameLookup> = lookUpFundName,
  listComing: () => boolean = listedTradesComing
): ReturnType<SendWithLookups> {
  const first = await send(mails);
  const due = fundNamesToLookUp(first.planned);
  if (due.size > 0 && first.listed_trades_wanted && listComing()) {
    console.log("No name is looked up yet: the broker's own list of trades is read first.");
    return { first, second: null };
  }
  const lookups: BrokerFundNameLookup[] = [];
  for (const [name, days] of [...due].slice(0, LOOKUPS_PER_IMPORT)) {
    const lookup = await lookUp(name, days);
    lookups.push(lookup);
    if (lookup.result.status === "failed") break;
  }
  return { first, second: lookups.length === 0 ? null : { details: await send({ ...mails, fund_name_lookups: lookups }), lookups } };
}

let sender: SendWithLookups = (mails, send) => sendAskingYahoo(mails, send);

/** For a program with no network (`documentReplay/stepPreload.ts`): no setting reaches it, so a real run always asks. */
export function replaceSendWithLookups(replacement: SendWithLookups): void {
  sender = replacement;
}

/** Sends the mails with the sender in place: the one that asks Yahoo. */
export const sendWithLookups: SendWithLookups = (mails, send) => sender(mails, send);
