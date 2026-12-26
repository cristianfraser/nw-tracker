/**
 * Which ticker a company name in a broker's mail is (`broker_fund_names`): a share trade's mail prints
 * the name alone, and the broker's own reads, which print both, need a signed-in session.
 *
 * **Settled without a person only when certain** ({@link judgeFundNameLookup}), from a public lookup the
 * feeder sends with the mails (`fund_name_lookups`). All of it must hold:
 *  - exactly one US listing, over-the-counter ones counted, prints the mail's name: spelling and legal
 *    form aside, never a likeness (`formats/securityName.ts`);
 *  - it is on an exchange, and quoted in the currency the trade was paid in;
 *  - every price the name's mails state lies within that listing's low and high of the mail's day,
 *    widened by {@link PRICE_ROUNDING}. The day's range and not a band around the close: a fill can only
 *    have happened inside it, so nothing has to be chosen. One price at least must be stated;
 *  - the broker's own reads do not print the name beside another symbol, or beside several.
 *
 * **Anything else is asked** (`broker-fund-name:<broker>:<name>`), with what the lookup found as
 * proposals. The answer ({@link confirmBrokerFundName}) is stored like a settled one and the waiting
 * mails, sent again on every poll, book.
 *
 * **A stored name is never changed by a read.** One that later prints the name beside other symbols raises
 * `broker-fund-name-contradicted:<broker>:<name>`, and new trades of the name wait meanwhile.
 */
import { z } from "zod";
import type { BrokerCatalogBroker, BrokerFundNameLookup, BrokerNotification, BrokerNotificationsPayload } from "nw-tracker-contracts";
import type { BrokerFundNameDto, BrokerFundNameQuestionDto, BrokerFundNamesResponse } from "nw-tracker-contracts/dto/brokerFundNames";
import type { AppMessagesAttentionResponse } from "nw-tracker-contracts/dto/sync";
import { FUND_NAME_QUESTION_REASONS, type FundNameQuestionReason, type FundNameTrade } from "nw-tracker-contracts/dto/brokerFundNames";
import { chileDayOf, collapseSpaces } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { listingsNamed } from "nw-tracker-contracts/formats/securityName";
import { insertAppMessage, openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { brokerInstrumentNameKey, brokerSymbolsForFundName } from "./brokerInstruments.js";
import { notificationChileYmd } from "./brokerNotifications.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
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
  origin: "public_lookup" | "person";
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

/** «BRK.B» and «BRK-B» are one share class: brokers and Yahoo spell it differently. */
const symbolKey = (symbol: string): string => symbol.trim().toUpperCase().replaceAll(".", "-");
const listedWith = (symbols: readonly string[], symbol: string): boolean => symbols.some((s) => symbolKey(s) === symbolKey(symbol));
const settledKey = (symbols: readonly string[]): string => [...new Set(symbols.map(symbolKey))].sort().join(",");

/** The other symbols the broker prints beside a stored name; null while nothing contradicts it. */
function contradictionOf(row: FundNameRow): string[] | null {
  const printed = brokerSymbolsForFundName(row.broker, row.name);
  if (printed.length === 0 || listedWith(printed, row.symbol) || settledKey(printed) === row.settled_against) return null;
  return printed;
}

/** Whether the ticker on file for a name is contradicted by the broker's own reads: its new trades wait. */
export function fundNameIsContradicted(broker: Broker, name: string): boolean {
  const row = storedFundName(broker, name);
  return row != null && contradictionOf(row) != null;
}

/** The trades of a batch that name `name` and state no ticker, the newest first. */
function tradesNaming(batch: readonly BrokerNotification[], name: string): (FundNameTrade & { currency: string })[] {
  const key = brokerInstrumentNameKey(name);
  return [...batch]
    .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at))
    .flatMap((n) =>
      (n.kind === "buy" || n.kind === "sell") && n.ticker == null && n.fund_name != null && n.currency != null && brokerInstrumentNameKey(n.fund_name) === key
        ? [{ day: notificationChileYmd(n), kind: n.kind, units: n.units, price: n.price, currency: n.currency }]
        : []
    );
}

type Verdict =
  | { settled: { symbol: string; listing_name: string; exchange: string; day: string; price: number; low: number; high: number } }
  | { ask: FundNameQuestionReason; candidates: Candidate[] };

/** Whether a lookup settles which listing a name is; the file's header states the rule. */
function judgeFundNameLookup(broker: Broker, lookup: BrokerFundNameLookup, trades: readonly (FundNameTrade & { currency: string })[]): Verdict {
  const { name, result } = lookup;
  const printed = brokerSymbolsForFundName(broker, name);
  const brokers = printed.map((symbol): Candidate => ({ symbol, name: null, exchange: null }));
  if (result.status === "failed") return { ask: "lookup_failed", candidates: brokers };
  const named = listingsNamed(name, result.listings);
  const shown = (named.length > 0 ? named : result.listings.slice(0, 5)).map((l): Candidate => ({ symbol: l.symbol, name: l.names[0] ?? null, exchange: l.exchange }));
  const ask = (reason: FundNameQuestionReason): Verdict => ({ ask: reason, candidates: [...brokers.filter((b) => !listedWith(shown.map((s) => s.symbol), b.symbol)), ...shown] });

  const [listing, ...others] = named;
  if (listing == null) return ask("no_listing");
  if (others.length > 0) return ask("several_listings");
  if (!result.complete) return ask("incomplete_answer");
  if (printed.some((s) => symbolKey(s) !== symbolKey(listing.symbol))) return ask("broker_lists_other");
  if (listing.venue !== "us_exchange") return ask("over_the_counter");
  const priced = trades.flatMap((t) => (t.price == null ? [] : [{ day: t.day, price: t.price }]));
  if (priced.length === 0) return ask("no_fill_price");
  const { traded } = result;
  if (traded == null || traded.symbol !== listing.symbol) return ask("no_price_that_day");
  if (trades.some((t) => t.currency !== traded.currency)) return ask("other_currency");
  const range = new Map(traded.days.map((d) => [d.day, d]));
  const held = priced.flatMap((t) => {
    const d = range.get(t.day);
    return d == null ? [] : [{ day: t.day, price: t.price, low: d.low, high: d.high }];
  });
  if (held.length < priced.length) return ask("no_price_that_day");
  if (held.some((t) => t.price < t.low - PRICE_ROUNDING || t.price > t.high + PRICE_ROUNDING)) return ask("price_out_of_range");
  return { settled: { symbol: listing.symbol, listing_name: requireAt(listing.names, 0, "the listing's name"), exchange: listing.exchange, ...requireAt(held, 0, "the newest trade") } };
}

/** The names a payload's lookups settle, by name key: what `prepare` registers before the plan. */
export function fundNamesTheLookupsSettle(payload: BrokerNotificationsPayload): Map<string, string> {
  const settled = new Map<string, string>();
  for (const lookup of payload.fund_name_lookups ?? []) {
    const verdict = judgeFundNameLookup(payload.broker, lookup, tradesNaming(payload.notifications, lookup.name));
    if ("settled" in verdict) settled.set(brokerInstrumentNameKey(lookup.name), verdict.settled.symbol);
  }
  return settled;
}

const TITLES = { fintual: "Fintual", racional: "Racional" } as const;

/**
 * Keeps what a payload's lookups say, before its mails are planned: a certain name is stored, any other
 * is a question. `resolves`: whether something on file already answers for the name.
 */
export function applyFundNameLookups(payload: BrokerNotificationsPayload, resolves: (name: string) => boolean): { name: string; symbol: string }[] {
  const { broker, notifications } = payload;
  const settled: { name: string; symbol: string }[] = [];
  for (const lookup of payload.fund_name_lookups ?? []) {
    const trades = tradesNaming(notifications, lookup.name);
    const currency = trades[0]?.currency;
    if (currency == null || resolves(lookup.name)) continue;
    const key = brokerInstrumentNameKey(lookup.name);
    const name = collapseSpaces(lookup.name);
    const verdict = judgeFundNameLookup(broker, lookup, trades);
    if ("ask" in verdict) {
      db.prepare(
        `INSERT INTO broker_fund_name_questions (broker, name_key, name, currency, reason, candidates_json, trades_json, looked_up_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (broker, name_key) DO UPDATE SET reason = excluded.reason, candidates_json = excluded.candidates_json, trades_json = excluded.trades_json, looked_up_at = excluded.looked_up_at`
      ).run(broker, key, name, currency, verdict.ask, JSON.stringify(verdict.candidates), JSON.stringify(trades.map(({ currency: _c, ...t }) => t)), lookup.looked_up_at);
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

type QuestionRow = { broker: Broker; name_key: string; name: string; currency: string; reason: string; candidates_json: string; trades_json: string; looked_up_at: string };

function storedQuestion(broker: Broker, nameKey: string): (BrokerFundNameQuestionDto & { looked_up_at: string }) | null {
  const row = db
    .prepare(`SELECT broker, name_key, name, currency, reason, candidates_json, trades_json, looked_up_at FROM broker_fund_name_questions WHERE broker = ? AND name_key = ?`)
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
  };
}

/** The mail poll sends waiting mails twice an hour: a lookup worth repeating is repeated at most this often. */
const LOOKUP_AGAIN_AFTER_MS = 60 * 60_000;

/**
 * Whether the feeder should look a name up (again): never looked up, or trades the last lookup did not
 * judge; after an hour, one that failed, or that was made on the newest trade's day, which it saw unfinished.
 */
export function fundNameLookupDue(broker: Broker, name: string, batch: readonly BrokerNotification[]): boolean {
  const question = storedQuestion(broker, brokerInstrumentNameKey(name));
  const trades = tradesNaming(batch, name);
  if (question == null || trades.length !== question.trades.length) return true;
  const lookedUp = new Date(question.looked_up_at);
  const unfinished = question.reason === "lookup_failed" || trades.some((t) => t.day >= chileDayOf(lookedUp));
  return unfinished && Date.now() - lookedUp.getTime() >= LOOKUP_AGAIN_AFTER_MS;
}

const QUESTION_PREFIX = "broker-fund-name:";
const CONTRADICTED_PREFIX = "broker-fund-name-contradicted:";
export const brokerFundNameConditionKey = (broker: Broker, name: string): string => `${QUESTION_PREFIX}${broker}:${brokerInstrumentNameKey(name)}`;
export const brokerFundNameContradictedConditionKey = (broker: Broker, name: string): string => `${CONTRADICTED_PREFIX}${broker}:${brokerInstrumentNameKey(name)}`;

/** Why a lookup settled nothing, for the condition's text; the app words the same reasons by their code. */
const REASON_TEXT: Record<Exclude<FundNameQuestionReason, "broker_contradicts">, string> = {
  lookup_failed: "the public lookup failed; a later import tries it again",
  no_listing: "no US listing has exactly that name",
  several_listings: "several US listings have that name",
  incomplete_answer: "the public lookup may have found more listings than it returned",
  over_the_counter: "its only listing of that name is quoted over the counter",
  no_fill_price: "no mail of it states a price to compare",
  no_price_that_day: "the listing of that name has no price on the day of a trade",
  price_out_of_range: "a mail's price is outside what the listing of that name traded at that day",
  other_currency: "the listing of that name is quoted in another currency",
  broker_lists_other: "the broker itself prints that name beside another ticker",
};

/**
 * After a broker's mails are planned: each name that still has no ticker and was looked up stands as its
 * question, and every other one ends, whatever answered it. The whole staged set is sent each time.
 */
export function settleFundNameQuestions(broker: Broker, unanswered: readonly string[]): void {
  const open = new Set(unanswered.map(brokerInstrumentNameKey));
  const asked = db.prepare(`SELECT name_key FROM broker_fund_name_questions WHERE broker = ?`).all(broker) as { name_key: string }[];
  const standing = new Set<string>();
  for (const { name_key } of asked) {
    if (!open.has(name_key)) {
      db.prepare(`DELETE FROM broker_fund_name_questions WHERE broker = ? AND name_key = ?`).run(broker, name_key);
      continue;
    }
    const q = storedQuestion(broker, name_key);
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

/** Holds every name on file of a broker to what the broker's reads print beside it: raised, or ended. */
export function settleFundNameContradictions(broker: Broker): void {
  for (const row of db.prepare(`SELECT ${FUND_NAME_COLUMNS} FROM broker_fund_names WHERE broker = ?`).all(broker) as FundNameRow[]) {
    const key = brokerFundNameContradictedConditionKey(broker, row.name);
    const printed = contradictionOf(row);
    if (printed == null) {
      resolveAppMessages(key);
      continue;
    }
    raiseConditionOnce(
      key,
      `${TITLES[broker]} prints another ticker for «${row.name}»`,
      `«${row.name}» is ${row.symbol} on file (${row.origin === "person" ? "you said so" : "settled from a public lookup"}), and ${TITLES[broker]} prints it beside ${printed.join(", ")}. ` +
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

/** The trades booked by a name that still stand on `symbol`'s position. */
function tradesStandingOn(row: FundNameRow): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM broker_fund_name_trades t JOIN movements m ON m.id = t.movement_id
         WHERE t.fund_name_id = ? AND EXISTS (SELECT 1 FROM accounts a WHERE a.id IN (m.from_account_id, m.to_account_id, m.account_id) AND a.equity_ticker = ?)`
      )
      .get(row.id, row.symbol) as { n: number }
  ).n;
}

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
    const settledAgainst = settledKey(brokerSymbolsForFundName(broker, name));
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
    const { looked_up_at: _at, ...question } = q;
    return question;
  }
  const contradicted = at(CONTRADICTED_PREFIX);
  const row = contradicted == null ? null : storedFundName(contradicted.broker, contradicted.nameKey);
  const printed = row == null ? null : contradictionOf(row);
  if (row == null || printed == null) return null;
  return {
    broker: row.broker,
    name: row.name,
    reason: "broker_contradicts",
    currency: row.currency,
    candidates: [{ symbol: row.symbol, name: row.listing_name, exchange: row.listing_exchange }, ...printed.map((symbol) => ({ symbol, name: null, exchange: null }))],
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
