/**
 * Which ticker a company name in a broker's mail is (`broker_fund_names`): a share trade's mail prints
 * the name alone, and the broker's own reads, which print both, need a signed-in session.
 *
 * **The broker's own dividend mails print the ticker beside the name** (`broker_dividend_names`): one ticker there, and
 * no other in its reads, is the name's, with no lookup (`tickerFromFundName`). Two are asked, like any doubt below.
 *
 * **The broker's own list of trades states the ticker of the very trade** (`brokerListedTrades.ts`): over what is printed
 * beside a name, under a person's answer and the ticker a name has on file.
 *
 * **Otherwise settled without a person only when certain** ({@link judgeFundNameLookup}), from a public lookup the
 * feeder sends with the mails (`fund_name_lookups`). All of it must hold:
 *  - exactly one US listing, over-the-counter ones counted, has the mail's name, spelling aside, and no
 *    other may be a line of the same company (`formats/securityName.ts`);
 *  - the lookup shows it returned every listing it found;
 *  - it is on an exchange, and quoted in the currency the trade was paid in;
 *  - every price the name's mails state lies within that listing's low and high of the mail's day,
 *    widened by {@link PRICE_ROUNDING}. The day's range and not a band around the close: a fill can only
 *    have happened inside it, so nothing has to be chosen. One price at least must be stated, and a
 *    mail sent before New York opened that day is of no trade of that day;
 *  - the broker's own reads, dividend mails and list of trades do not say another symbol, or several, and no trade of the
 *    name is on file on another ticker.
 *
 * **Anything else is asked** (`broker-fund-name:<broker>:<name>`), with what the lookup found as
 * proposals. The answer ({@link confirmBrokerFundName}) is stored like a settled one and the waiting
 * mails, sent again on every poll, book. A lookup that may still end otherwise (it failed, or saw the
 * trade's day unfinished) is made {@link LOOKUPS_BEFORE_ASKING} times first; once asked, none is made.
 *
 * **A name whose trades are on file is the ticker they are on** ({@link carryOverBookedNames}): it is
 * neither looked up nor asked.
 *
 * **A stored name is never changed by a read.** Other symbols the broker's reads print beside it, any other one
 * its dividend mails print or its list states (even with the stored one: a ticker learned from the first is not certain any
 * more, nor is one only a dividend mail or only the list said once a read prints several), or a trade of it
 * on file on another ticker, raise `broker-fund-name-contradicted:<broker>:<name>`, and new trades of the
 * name wait meanwhile, but one the list itself states on the ticker on file. A mail that is booked stays the row it is
 * (`brokerBookedTrades.ts`).
 */
import { z } from "zod";
import type { BrokerCatalogBroker, BrokerFundNameLookup, BrokerNotification, BrokerNotificationsPayload } from "nw-tracker-contracts";
import type { BrokerFundNameDto, BrokerFundNameQuestionDto, BrokerFundNamesResponse } from "nw-tracker-contracts/dto/brokerFundNames";
import type { AppMessagesAttentionResponse } from "nw-tracker-contracts/dto/sync";
import { FUND_NAME_QUESTION_REASONS, type FundNameQuestionReason, type FundNameTrade } from "nw-tracker-contracts/dto/brokerFundNames";
import { chileDayOf, collapseSpaces } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { listingsOfName } from "nw-tracker-contracts/formats/securityName";
import { insertAppMessage, openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { bookedSymbolsByName, isNamedTrade } from "./brokerBookedTrades.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { bookedByListAlone, listedSymbolsForFundName } from "./brokerListedTrades.js";
import { bookedByDividendsAlone, brokerInstrumentNameKey, brokerSymbolsForFundName, dividendSymbolsForFundName, symbolKey } from "./brokerInstruments.js";
import { notificationChileYmd } from "./brokerNotifications.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { marketWallClock, NYSE } from "./marketSession.js";
import { marketSymbol, registerInstrument, type InstrumentFacts } from "./marketSymbols.js";
import { describeSymbol } from "./priceProviders/index.js";
import { requireAt } from "./requireAt.js";

/** Mails print a price to the cent: half of one is the most its rounding moves it out of the day's range. */
const PRICE_ROUNDING = 0.005 + 1e-9;

type Broker = BrokerCatalogBroker;
type Candidate = BrokerFundNameQuestionDto["candidates"][number];

type FundNameRow = {
  id: number;
  broker: Broker;
  name_key: string;
  name: string;
  symbol: string;
  currency: string;
  origin: BrokerFundNameDto["origin"];
  listing_name: string | null;
  listing_exchange: string | null;
  trade_day: string | null;
  fill_price: number | null;
  day_low: number | null;
  day_high: number | null;
  settled_against: string | null;
  created_at: string;
};

const FUND_NAME_COLUMNS = `id, broker, name_key, name, symbol, currency, origin, listing_name, listing_exchange, trade_day, fill_price, day_low, day_high, settled_against, created_at`;

function storedFundName(broker: Broker, name: string): FundNameRow | null {
  const row = db.prepare(`SELECT ${FUND_NAME_COLUMNS} FROM broker_fund_names WHERE broker = ? AND name_key = ?`).get(broker, brokerInstrumentNameKey(name));
  return (row as FundNameRow | undefined) ?? null;
}

/** The ticker on file for a name, settled or confirmed. */
export function storedSymbolForFundName(broker: Broker, name: string): string | null {
  return storedFundName(broker, name)?.symbol ?? null;
}

const listedWith = (symbols: readonly string[], symbol: string): boolean => symbols.some((s) => symbolKey(s) === symbolKey(symbol));
const settledKey = (symbols: readonly string[]): string => [...new Set(symbols.map(symbolKey))].sort().join(",");

/** The tickers the trades of a stored name stand on, each with how many. */
function tradesByTicker(rowId: number): { symbol: string; n: number }[] {
  return db
    .prepare(
      `SELECT a.equity_ticker AS symbol, COUNT(DISTINCT m.id) AS n FROM broker_fund_name_trades t JOIN movements m ON m.id = t.movement_id
       JOIN accounts a ON a.id IN (m.from_account_id, m.to_account_id, m.account_id)
       WHERE t.fund_name_id = ? AND a.equity_ticker IS NOT NULL GROUP BY a.equity_ticker ORDER BY a.equity_ticker`
    )
    .all(rowId) as { symbol: string; n: number }[];
}

/**
 * The symbols that say a name is not `symbol`: any other of the broker's dividend mails' and of its own list of trades, and
 * its reads' unless `symbol` is among them, or then too when only a dividend mail, or only the list, said the ticker.
 */
function printedAgainst(broker: Broker, name: string, symbol: string): string[] {
  const read = brokerSymbolsForFundName(broker, name);
  const against = listedWith(read, symbol) && !bookedByDividendsAlone(broker, name, symbol) && !bookedByListAlone(broker, name, symbol) ? [] : read;
  return [...new Set([...against, ...dividendSymbolsForFundName(broker, name), ...listedSymbolsForFundName(broker, name)])].filter((s) => symbolKey(s) !== symbolKey(symbol));
}

type Contradiction = { printed: string[]; booked: string[] };

/** What on file says a stored name is not `symbol`: what the broker prints against it, and its trades on another ticker. */
function othersThan(row: FundNameRow, symbol: string): Contradiction {
  return {
    printed: printedAgainst(row.broker, row.name, symbol),
    booked: tradesByTicker(row.id).flatMap((t) => (symbolKey(t.symbol) === symbolKey(symbol) ? [] : [t.symbol])),
  };
}
const contradictionKey = (c: Contradiction): string => settledKey([...c.printed, ...c.booked]);

/** What contradicts a stored name; null with nothing, or with what the person already answered. */
function contradictionOf(row: FundNameRow): Contradiction | null {
  const others = othersThan(row, row.symbol);
  const key = contradictionKey(others);
  return key === "" || key === row.settled_against ? null : others;
}

/** Whether something on file contradicts the ticker of a name: its new trades wait. */
export function fundNameIsContradicted(broker: Broker, name: string): boolean {
  const row = storedFundName(broker, name);
  return row != null && contradictionOf(row) != null;
}

type NamingTrade = FundNameTrade & { currency: string; /** Whether New York had opened that day when the mail was sent. */ traded: boolean };

/** Minutes of 09:30, when New York opens. */
const NEW_YORK_OPENS = 9 * 60 + 30;
function sentOnceOpen(n: BrokerNotification): boolean {
  const clock = marketWallClock(NYSE, new Date(n.occurred_at));
  return clock.ymd === notificationChileYmd(n) && clock.hour * 60 + clock.minute >= NEW_YORK_OPENS;
}

/** The trades of a batch that name `name` and state no ticker, the newest first. */
function tradesNaming(batch: readonly BrokerNotification[], name: string): NamingTrade[] {
  const key = brokerInstrumentNameKey(name);
  return [...batch]
    .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at))
    .flatMap((n) =>
      isNamedTrade(n) && n.currency != null && brokerInstrumentNameKey(n.fund_name) === key
        ? [{ day: notificationChileYmd(n), kind: n.kind, units: n.units, price: n.price, currency: n.currency, traded: sentOnceOpen(n) }]
        : []
    );
}

type Verdict =
  | { settled: { symbol: string; listing_name: string; exchange: string; day: string; price: number; low: number; high: number } }
  | { ask: FundNameQuestionReason; candidates: Candidate[] };

/** Whether a lookup settles which listing a name is; the file's header states the rule. */
function judgeFundNameLookup(broker: Broker, lookup: BrokerFundNameLookup, trades: readonly NamingTrade[], bookedOn: readonly string[], batch: readonly BrokerNotification[]): Verdict {
  const { name, result } = lookup;
  const printed = [...new Set([...brokerSymbolsForFundName(broker, name), ...dividendSymbolsForFundName(broker, name, batch), ...listedSymbolsForFundName(broker, name, batch)])];
  const brokers = [...new Set([...printed, ...bookedOn])].map((symbol): Candidate => ({ symbol, name: null, exchange: null }));
  if (result.status === "failed") return { ask: "lookup_failed", candidates: brokers };
  const { exact, alike } = listingsOfName(name, result.listings);
  const shown = (alike.length > 0 ? alike : result.listings.slice(0, 5)).map((l): Candidate => ({ symbol: l.symbol, name: l.names[0] ?? null, exchange: l.exchange }));
  const ask = (reason: FundNameQuestionReason): Verdict => ({ ask: reason, candidates: [...brokers.filter((b) => !listedWith(shown.map((s) => s.symbol), b.symbol)), ...shown] });

  if (alike.length > 1) return ask("several_listings");
  if (!result.complete) return ask("incomplete_answer");
  const [listing] = exact;
  if (listing == null) return ask("no_listing");
  if (bookedOn.some((s) => symbolKey(s) !== symbolKey(listing.symbol))) return ask("booked_on_other");
  if (printed.some((s) => symbolKey(s) !== symbolKey(listing.symbol))) return ask("broker_lists_other");
  if (listing.venue !== "us_exchange") return ask("over_the_counter");
  const priced = trades.flatMap((t) => (t.price == null ? [] : [{ day: t.day, price: t.price, traded: t.traded }]));
  if (priced.length === 0) return ask("no_fill_price");
  const { traded } = result;
  if (traded == null || traded.symbol !== listing.symbol) return ask("no_price_that_day");
  if (trades.some((t) => t.currency !== traded.currency)) return ask("other_currency");
  const range = new Map(traded.days.map((d) => [d.day, d]));
  const held = priced.flatMap((t) => {
    const d = range.get(t.day);
    return d == null || !t.traded ? [] : [{ day: t.day, price: t.price, low: d.low, high: d.high }];
  });
  if (held.length < priced.length) return ask("no_price_that_day");
  if (held.some((t) => t.price < t.low - PRICE_ROUNDING || t.price > t.high + PRICE_ROUNDING)) return ask("price_out_of_range");
  return { settled: { symbol: listing.symbol, listing_name: requireAt(listing.names, 0, "the listing's name"), exchange: listing.exchange, ...requireAt(held, 0, "the newest trade") } };
}

/** The names a payload's lookups settle, by name key: what `prepare` registers before the plan. */
export function fundNamesTheLookupsSettle(payload: BrokerNotificationsPayload): Map<string, string> {
  const settled = new Map<string, string>();
  if (payload.fund_name_lookups == null) return settled;
  const booked = bookedSymbolsByName(payload.broker, payload.notifications);
  for (const lookup of payload.fund_name_lookups ?? []) {
    const key = brokerInstrumentNameKey(lookup.name);
    const verdict = judgeFundNameLookup(payload.broker, lookup, tradesNaming(payload.notifications, lookup.name), booked.get(key)?.symbols ?? [], payload.notifications);
    if ("settled" in verdict) settled.set(key, verdict.settled.symbol);
  }
  return settled;
}

const TITLES = { fintual: "Fintual", racional: "Racional" } as const;

/**
 * Keeps the ticker of every name whose trades are on file, from the rows its mails were booked as: an
 * installation that booked them before names were data is asked nothing, and what a name later resolves
 * to by another way never moves it. Trades on several tickers keep nothing: they contradict each other.
 */
export function carryOverBookedNames(broker: Broker, batch: readonly BrokerNotification[]): void {
  for (const [key, { name, currency, symbols }] of bookedSymbolsByName(broker, batch)) {
    const [symbol, ...others] = symbols;
    if (symbol == null || others.length > 0 || storedFundName(broker, name) != null) continue;
    db.prepare(`INSERT INTO broker_fund_names (broker, name_key, name, symbol, currency, origin) VALUES (?, ?, ?, ?, ?, 'booked_trades')`).run(broker, key, collapseSpaces(name), symbol, currency);
  }
}

/**
 * Keeps what a payload's lookups say, before its mails are planned: a certain name is stored, any other
 * is a question. `resolves`: whether something on file already answers for the name.
 */
export function applyFundNameLookups(payload: BrokerNotificationsPayload, resolves: (name: string) => boolean): { name: string; symbol: string }[] {
  const { broker, notifications } = payload;
  const settled: { name: string; symbol: string }[] = [];
  if (payload.fund_name_lookups == null) return settled;
  const booked = bookedSymbolsByName(broker, notifications);
  for (const lookup of payload.fund_name_lookups ?? []) {
    const trades = tradesNaming(notifications, lookup.name);
    const currency = trades[0]?.currency;
    if (currency == null || resolves(lookup.name)) continue;
    const key = brokerInstrumentNameKey(lookup.name);
    const name = collapseSpaces(lookup.name);
    const verdict = judgeFundNameLookup(broker, lookup, trades, booked.get(key)?.symbols ?? [], notifications);
    if ("ask" in verdict) {
      const standing = storedQuestion(broker, key);
      // What a person has been asked stays as it was found.
      if (standing != null && isAsked(standing) && verdict.ask === "lookup_failed") continue;
      db.prepare(
        `INSERT INTO broker_fund_name_questions (broker, name_key, name, currency, reason, candidates_json, trades_json, looked_up_at, final) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (broker, name_key) DO UPDATE SET reason = excluded.reason, candidates_json = excluded.candidates_json, trades_json = excluded.trades_json, looked_up_at = excluded.looked_up_at,
           final = excluded.final, lookups = lookups + 1`
      ).run(broker, key, name, currency, verdict.ask, JSON.stringify(verdict.candidates), tradesJson(trades), lookup.looked_up_at, isFinal(verdict.ask, trades, lookup.looked_up_at) ? 1 : 0);
      continue;
    }
    const s = verdict.settled;
    db.prepare(
      `INSERT INTO broker_fund_names (broker, name_key, name, symbol, currency, origin, listing_name, listing_exchange, trade_day, fill_price, day_low, day_high)
       VALUES (?, ?, ?, ?, ?, 'public_lookup', ?, ?, ?, ?, ?, ?)`
    ).run(broker, key, name, s.symbol, currency, s.listing_name, s.exchange, s.day, s.price, s.low, s.high);
    settled.push({ name, symbol: s.symbol });
    insertAppMessage(
      "notification",
      `${TITLES[broker]}'s «${name}» is ${s.symbol}`,
      `Its trade mails print no ticker. One US listing alone has that name, ${s.symbol} («${s.listing_name}», ${s.exchange}), and the mail of ${s.day} states a price of ${s.price} ` +
        `${currency.toUpperCase()}, inside its range of that day (${s.low} to ${s.high}). Its trades are booked on it. If it is wrong, correct it under Control panel → Catalogs.`
    );
  }
  return settled;
}

const candidatesSchema = z.array(z.object({ symbol: z.string(), name: z.string().nullable(), exchange: z.string().nullable() }));
const tradesSchema = z.array(z.object({ day: z.string(), kind: z.enum(["buy", "sell"]), units: z.string().nullable(), price: z.number().nullable() }));
const reasonSchema = z.enum(FUND_NAME_QUESTION_REASONS);

type QuestionRow = { broker: Broker; name_key: string; name: string; currency: string; reason: string; candidates_json: string; trades_json: string; looked_up_at: string; final: number; lookups: number };
type StoredQuestion = BrokerFundNameQuestionDto & Pick<QuestionRow, "looked_up_at" | "final" | "lookups">;

const tradesJson = (trades: readonly NamingTrade[]): string => JSON.stringify(trades.map(({ day, kind, units, price }): FundNameTrade => ({ day, kind, units, price })));

function storedQuestion(broker: Broker, nameKey: string): StoredQuestion | null {
  const row = db
    .prepare(`SELECT broker, name_key, name, currency, reason, candidates_json, trades_json, looked_up_at, final, lookups FROM broker_fund_name_questions WHERE broker = ? AND name_key = ?`)
    .get(broker, nameKey) as QuestionRow | undefined;
  if (row == null) return null;
  const at = `broker_fund_name_questions ${broker} «${row.name}»`;
  return {
    broker,
    name: row.name,
    reason: reasonSchema.parse(row.reason),
    currency: row.currency,
    candidates: parseJsonWith(candidatesSchema, row.candidates_json, at),
    trades: parseJsonWith(tradesSchema, row.trades_json, at),
    looked_up_at: row.looked_up_at,
    final: row.final,
    lookups: row.lookups,
  };
}

/** The mail poll sends waiting mails twice an hour: a lookup worth repeating is repeated at most this often. */
const LOOKUP_AGAIN_AFTER_MS = 60 * 60_000;
/** The lookups of a name that may still end otherwise before a person is asked. */
const LOOKUPS_BEFORE_ASKING = 3;

/** Whether the same lookup made again would say the same: not one that failed, nor one that saw a trade's day unfinished. */
function isFinal(reason: FundNameQuestionReason, trades: readonly NamingTrade[], lookedUpAt: string): boolean {
  if (reason === "lookup_failed") return false;
  if (reason !== "no_price_that_day" && reason !== "price_out_of_range") return true;
  const lookedUpOn = chileDayOf(new Date(lookedUpAt));
  return trades.every((t) => t.day < lookedUpOn);
}

/** Whether a name's lookups are over and the person is asked. */
const isAsked = (q: Pick<StoredQuestion, "final" | "lookups">): boolean => q.final === 1 || q.lookups >= LOOKUPS_BEFORE_ASKING;

/**
 * Whether the feeder should look a name up (again): never looked up, or not asked yet and, an hour after a
 * lookup that failed or the day after one that saw a trade's day unfinished.
 */
export function fundNameLookupDue(broker: Broker, name: string): boolean {
  const question = storedQuestion(broker, brokerInstrumentNameKey(name));
  if (question == null) return true;
  if (isAsked(question)) return false;
  const lookedUp = new Date(question.looked_up_at);
  return question.reason === "lookup_failed" ? Date.now() - lookedUp.getTime() >= LOOKUP_AGAIN_AFTER_MS : chileDayOf(lookedUp) < chileCalendarTodayYmd();
}

const QUESTION_PREFIX = "broker-fund-name:";
const CONTRADICTED_PREFIX = "broker-fund-name-contradicted:";
export const brokerFundNameConditionKey = (broker: Broker, name: string): string => `${QUESTION_PREFIX}${broker}:${brokerInstrumentNameKey(name)}`;
export const brokerFundNameContradictedConditionKey = (broker: Broker, name: string): string => `${CONTRADICTED_PREFIX}${broker}:${brokerInstrumentNameKey(name)}`;

/** Why a lookup settled nothing, for the condition's text; the app words the same reasons by their code. */
const REASON_TEXT: Record<Exclude<FundNameQuestionReason, "broker_contradicts">, string> = {
  lookup_failed: "the public lookup failed each time it was tried",
  no_listing: "no US listing has exactly that name",
  several_listings: "several US listings have that name",
  incomplete_answer: "the public lookup may have found more listings than it returned",
  over_the_counter: "its only listing of that name is quoted over the counter",
  no_fill_price: "no mail of it states a price to compare",
  no_price_that_day: "the listing of that name has no price on the day of a trade",
  price_out_of_range: "a mail's price is outside what the listing of that name traded at that day",
  other_currency: "the listing of that name is quoted in another currency",
  broker_lists_other: "the broker itself prints that name beside another ticker",
  booked_on_other: "trades of that name are on file on another ticker",
};

/**
 * After a broker's mails are planned: each name that still has no ticker and whose lookups are over stands
 * as its question, with the trades that wait now, and every other one ends, whatever answered it. The whole
 * staged set is sent each time.
 */
export function settleFundNameQuestions(broker: Broker, unanswered: readonly string[], batch: readonly BrokerNotification[]): void {
  const open = new Set(unanswered.map(brokerInstrumentNameKey));
  const asked = db.prepare(`SELECT name_key FROM broker_fund_name_questions WHERE broker = ?`).all(broker) as { name_key: string }[];
  const standing = new Set<string>();
  for (const { name_key } of asked) {
    if (!open.has(name_key)) {
      db.prepare(`DELETE FROM broker_fund_name_questions WHERE broker = ? AND name_key = ?`).run(broker, name_key);
      continue;
    }
    db.prepare(`UPDATE broker_fund_name_questions SET trades_json = ? WHERE broker = ? AND name_key = ?`).run(tradesJson(tradesNaming(batch, name_key)), broker, name_key);
    const q = storedQuestion(broker, name_key);
    if (q != null && !isAsked(q)) continue;
    if (q == null || q.reason === "broker_contradicts") throw new Error(`broker_fund_name_questions: ${broker} «${name_key}» is no question a lookup leaves`);
    const key = brokerFundNameConditionKey(broker, q.name);
    standing.add(key);
    raiseConditionOnce(
      key,
      `Which ticker is ${TITLES[broker]}'s «${q.name}»?`,
      `${TITLES[broker]}'s mails name «${q.name}» in ${q.trades.length} trade(s) and print no ticker, and ${REASON_TEXT[q.reason]}. ` +
        `Nothing is booked by a guess: answer once under «Needs attention» (Control panel → Activity), and the mails that wait book on the next import.` +
        (q.candidates.length > 0 ? ` Found: ${q.candidates.map((c) => (c.name == null ? c.symbol : `${c.symbol} («${c.name}»)`)).join(", ")}.` : "")
    );
  }
  for (const key of openAppMessageKeys(`${QUESTION_PREFIX}${broker}:`)) if (!standing.has(key)) resolveAppMessages(key);
}

const ORIGIN_TEXT: Record<FundNameRow["origin"], string> = { person: "you said so", public_lookup: "settled from a public lookup", booked_trades: "from its trades already booked" };

/** Holds every name on file of a broker to what the broker's reads print beside it and to its own trades: raised, or ended. */
export function settleFundNameContradictions(broker: Broker): void {
  for (const row of db.prepare(`SELECT ${FUND_NAME_COLUMNS} FROM broker_fund_names WHERE broker = ?`).all(broker) as FundNameRow[]) {
    const key = brokerFundNameContradictedConditionKey(broker, row.name);
    const others = contradictionOf(row);
    if (others == null) {
      resolveAppMessages(key);
      continue;
    }
    const against = [
      ...(others.printed.length > 0 ? [`${TITLES[broker]} prints it beside ${others.printed.join(", ")}`] : []),
      ...(others.booked.length > 0 ? [`trades of it are on file on ${others.booked.join(", ")}`] : []),
    ];
    raiseConditionOnce(
      key,
      `Another ticker for ${TITLES[broker]}'s «${row.name}»`,
      `«${row.name}» is ${row.symbol} on file (${ORIGIN_TEXT[row.origin]}), and ${against.join(", and ")}. ` +
        `Nothing on file was changed, and new trades of that name wait. Answer which one it is under «Needs attention» (Control panel → Activity).`
    );
  }
}

/** Remembers that a trade on file is there by the name's ticker. */
export function recordFundNameTrade(broker: Broker, name: string, movementId: number): void {
  const row = storedFundName(broker, name);
  if (row == null) return;
  db.prepare(`INSERT INTO broker_fund_name_trades (movement_id, fund_name_id) VALUES (?, ?) ON CONFLICT (movement_id) DO UPDATE SET fund_name_id = excluded.fund_name_id`).run(movementId, row.id);
}

/** The trades booked by a name that still stand on its ticker. */
const tradesStandingOn = (row: FundNameRow): number => tradesByTicker(row.id).find((t) => t.symbol === row.symbol)?.n ?? 0;

function fundNameDto(row: FundNameRow): BrokerFundNameDto {
  const { listing_name, listing_exchange, trade_day, fill_price, day_low, day_high } = row;
  return {
    broker: row.broker,
    name: row.name,
    symbol: row.symbol,
    origin: row.origin,
    currency: row.currency,
    evidence:
      listing_name != null && listing_exchange != null && trade_day != null && fill_price != null && day_low != null && day_high != null
        ? { listing_name, exchange: listing_exchange, day: trade_day, price: fill_price, low: day_low, high: day_high }
        : null,
    created_at: row.created_at,
  };
}

export function listBrokerFundNames(): BrokerFundNamesResponse {
  return { names: (db.prepare(`SELECT ${FUND_NAME_COLUMNS} FROM broker_fund_names ORDER BY broker, name_key`).all() as FundNameRow[]).map(fundNameDto) };
}

/**
 * The person's answer: `name` is `symbol`. Only a name the app asked about or has on file is taken, and
 * only a ticker the price provider quotes in the currency its trades were paid in (registered here when the
 * registry lacks it). A ticker is not changed under trades booked on the old one: their mails, sent
 * again, would book beside them.
 */
export async function confirmBrokerFundName(
  answer: { broker: Broker; name: string; symbol: string },
  describe: typeof describeSymbol = describeSymbol
): Promise<BrokerFundNameDto> {
  const { broker, symbol } = answer;
  const key = brokerInstrumentNameKey(answer.name);
  const asked = storedFundName(broker, answer.name) ?? storedQuestion(broker, key);
  if (asked == null) throw new InputError(`no trade of ${TITLES[broker]} waits for the ticker of «${answer.name}»`, 404);
  const { name, currency } = asked;
  const refuseUnderTrades = (row: FundNameRow | null) => {
    if (row == null || row.symbol === symbol) return;
    const standing = tradesStandingOn(row);
    if (standing > 0) {
      throw new InputError(
        `${standing} trade(s) of «${name}» are booked on ${row.symbol}: delete them on its page first, then answer again; their mails book them on ${symbol} on the next import`,
        409,
        { code: "fund_name_has_trades" }
      );
    }
  };
  refuseUnderTrades(storedFundName(broker, name));

  const known = marketSymbol(symbol);
  const facts: InstrumentFacts =
    known ??
    (await describe(symbol, "yahoo").catch((e: unknown): never => {
      throw new InputError(e instanceof Error ? e.message : String(e));
    }));
  if (facts.quote_currency !== currency) {
    throw new InputError(`${symbol} is quoted in ${facts.quote_currency?.toUpperCase() ?? "no currency"}, and the trades of «${name}» were paid in ${currency.toUpperCase()}`);
  }
  return db.transaction(() => {
    const row = storedFundName(broker, name);
    refuseUnderTrades(row);
    if (known == null) registerInstrument(symbol, facts, "yahoo");
    const settledAgainst = row != null ? contradictionKey(othersThan(row, symbol)) : settledKey(printedAgainst(broker, name, symbol));
    // What proved a ticker says nothing of another one.
    if (row != null && row.symbol !== symbol) db.prepare(`DELETE FROM broker_fund_names WHERE id = ?`).run(row.id);
    db.prepare(
      `INSERT INTO broker_fund_names (broker, name_key, name, symbol, currency, origin, settled_against) VALUES (?, ?, ?, ?, ?, 'person', ?)
       ON CONFLICT (broker, name_key) DO UPDATE SET origin = 'person', settled_against = excluded.settled_against`
    ).run(broker, key, name, symbol, currency, settledAgainst);
    db.prepare(`DELETE FROM broker_fund_name_questions WHERE broker = ? AND name_key = ?`).run(broker, key);
    resolveAppMessages(brokerFundNameConditionKey(broker, name));
    settleFundNameContradictions(broker);
    const stored = storedFundName(broker, name);
    if (stored == null) throw new Error(`broker_fund_names: «${name}» is not on file after its answer`);
    return fundNameDto(stored);
  })();
}

/** What an open condition asks, when it is one of these: its question for the client's form. */
function fundNameQuestionOf(conditionKey: string): BrokerFundNameQuestionDto | null {
  const at = (prefix: string): { broker: Broker; nameKey: string } | null => {
    const m = new RegExp(`^${prefix}(fintual|racional):(.+)$`, "s").exec(conditionKey);
    return m == null ? null : { broker: requireAt(m, 1, "the key's broker") as Broker, nameKey: requireAt(m, 2, "the key's name") };
  };
  const asked = at(QUESTION_PREFIX);
  if (asked != null) {
    const q = storedQuestion(asked.broker, asked.nameKey);
    if (q == null) return null;
    const { looked_up_at: _at, final: _final, lookups: _lookups, ...question } = q;
    return question;
  }
  const contradicted = at(CONTRADICTED_PREFIX);
  const row = contradicted == null ? null : storedFundName(contradicted.broker, contradicted.nameKey);
  const others = row == null ? null : contradictionOf(row);
  if (row == null || others == null) return null;
  return {
    broker: row.broker,
    name: row.name,
    reason: others.printed.length > 0 ? "broker_contradicts" : "booked_on_other",
    currency: row.currency,
    candidates: [{ symbol: row.symbol, name: row.listing_name, exchange: row.listing_exchange }, ...[...new Set([...others.printed, ...others.booked])].map((symbol) => ({ symbol, name: null, exchange: null }))],
    trades: [],
  };
}

/** Adds to each open condition of «Needs attention» that asks for a name's ticker what its form needs. */
export function withFundNameQuestions(body: AppMessagesAttentionResponse): AppMessagesAttentionResponse {
  return {
    ...body,
    open: body.open.map((entry) => {
      const question = entry.message.condition_key == null ? null : fundNameQuestionOf(entry.message.condition_key);
      return question == null ? entry : { ...entry, fund_name_question: question };
    }),
  };
}
