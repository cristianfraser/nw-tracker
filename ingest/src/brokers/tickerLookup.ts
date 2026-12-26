/**
 * What Yahoo's public pages state about the company or fund name of a trade mail that prints no ticker:
 * the US listings its symbol search finds for the name and, where exactly one prints that same name, the
 * range that listing traded in on the trades' days. Facts only, sent with the mails
 * (`fund_name_lookups`): whether they settle the name is the server's to decide (`brokerFundNames.ts`).
 */
import { brokerFundNameLookupSchema, FUND_NAME_LISTINGS_MAX, type BrokerFundNameLookup, type BrokerNotificationPlanRow } from "nw-tracker-contracts";
import { listingsNamed } from "nw-tracker-contracts/formats/securityName";
import { z } from "zod";

type Answer = Extract<BrokerFundNameLookup["result"], { status: "answered" }>;
type Listing = Answer["listings"][number];

/** Yahoo's codes of the US venues: the exchanges (Nasdaq's tiers, NYSE, Arca, American, Cboe), then the over-the-counter tiers. */
const US_VENUES: Readonly<Record<string, Listing["venue"]>> = {
  NMS: "us_exchange", NGM: "us_exchange", NCM: "us_exchange", NYQ: "us_exchange", PCX: "us_exchange", ASE: "us_exchange", BTS: "us_exchange",
  PNK: "us_otc", OQB: "us_otc", OQX: "us_otc", OEM: "us_otc", OID: "us_otc",
};
const SECURITY_TYPES = new Set(["EQUITY", "ETF"]);
/** Every quote asked for: a search that returns them all may have more. */
const QUOTES_ASKED = FUND_NAME_LISTINGS_MAX;

const searchSchema = z.object({
  quotes: z.array(
    z.object({ symbol: z.string().optional(), quoteType: z.string().optional(), exchange: z.string().optional(), longname: z.string().optional(), shortname: z.string().optional() })
  ),
});

const pricesSchema = z.array(z.number().nullable());
const chartSchema = z.object({
  chart: z.object({
    result: z
      .array(
        z.object({
          meta: z.object({ currency: z.string().nullish(), exchangeTimezoneName: z.string() }),
          timestamp: z.array(z.number()).optional(),
          indicators: z.object({ quote: z.array(z.object({ low: pricesSchema.optional(), high: pricesSchema.optional() })) }),
          events: z.object({ splits: z.record(z.string(), z.object({ date: z.number(), numerator: z.number().positive(), denominator: z.number().positive() })).optional() }).optional(),
        })
      )
      .min(1),
  }),
});

/** The US shares and funds of a search answer, and whether it can have left any out. */
export function listingsFromSearch(body: unknown): Pick<Answer, "complete" | "listings"> {
  const { quotes } = searchSchema.parse(body);
  const listings = quotes.flatMap((q): Listing[] => {
    const venue = q.exchange == null ? undefined : US_VENUES[q.exchange];
    if (q.symbol == null || q.exchange == null || venue == null || !SECURITY_TYPES.has(q.quoteType ?? "")) return [];
    const names = [...new Set([q.longname, q.shortname].flatMap((n) => (n?.trim() ? [n.trim()] : [])))];
    return [{ symbol: q.symbol.toUpperCase(), names, exchange: q.exchange, venue }];
  });
  return { complete: quotes.length < QUOTES_ASKED, listings };
}

/**
 * What a listing traded between on each of `days`, from a chart read from the first of them to now. Yahoo
 * states past prices divided by every split since, so each day's is multiplied back by the later ones:
 * the mail states the price of the day itself. A day with no bar is left out.
 */
export function tradedOnDays(symbol: string, body: unknown, days: readonly string[]): NonNullable<Answer["traded"]> {
  const [chart] = chartSchema.parse(body).chart.result;
  if (chart == null) throw new Error(`Yahoo's chart of ${symbol} is empty`);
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

/** Looks one name up. A lookup that fails says so: the server asks the person, and the next import tries again. */
export async function lookUpFundName(name: string, days: readonly string[], read: ReadJson = readYahoo): Promise<BrokerFundNameLookup> {
  const looked_up_at = new Date().toISOString();
  try {
    const found = listingsFromSearch(
      await read(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(name)}&quotesCount=${QUOTES_ASKED}&newsCount=0&listsCount=0`)
    );
    const [only, ...others] = listingsNamed(name, found.listings);
    const first = [...days].sort()[0];
    let traded: Answer["traded"] = null;
    if (only != null && others.length === 0 && first != null) {
      const from = Date.parse(`${first}T00:00:00Z`) / 1000;
      const to = Math.ceil(Date.now() / 1000);
      traded = tradedOnDays(
        only.symbol,
        await read(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(only.symbol)}?period1=${from}&period2=${to}&interval=1d&events=split`),
        days
      );
    }
    // Held to the kind here: an answer it does not take is a failed lookup, not a refused send of every mail.
    return brokerFundNameLookupSchema.parse({ name, looked_up_at, result: { status: "answered", ...found, traded } });
  } catch (err) {
    return { name, looked_up_at, result: { status: "failed", error: (err instanceof Error ? err.message : String(err)).slice(0, 500) || "unknown error" } };
  }
}

/** The names a plan asks to have looked up, each with the days of its trades. */
export function fundNamesToLookUp(planned: readonly BrokerNotificationPlanRow[]): Map<string, string[]> {
  const days = new Map<string, string[]>();
  for (const r of planned) {
    if (!r.unknown_fund?.lookup_due) continue;
    days.set(r.unknown_fund.name, [...new Set([...(days.get(r.unknown_fund.name) ?? []), r.occurred_on])]);
  }
  return days;
}
