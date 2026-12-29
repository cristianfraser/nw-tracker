/**
 * The trades a broker lists itself (`broker.listed_trades`), as evidence of which ticker the company name of a trade
 * mail is: the mail prints no ticker, and the list states that very trade's. A stock sold before the first positions
 * read, which paid no dividend, is named nowhere else but in the catalog. Nothing is booked from here
 * (`fintualWalletListApply.ts` books from the compared list, under its own gates): the mail books itself.
 *
 * **A mail is a listed trade** ({@link matchedTrades}) of its kind, its Chile day, its cents and its shares as the mail
 * prints them ({@link sharesAsPrinted}), when the two are each other's only candidate. Several alike of one ticker
 * are too when there are as many mails as listed trades: whichever is which, each mail's ticker is the same. A listed
 * trade whose row on file came from another mail is that one's; one whose row no mail is known for (the list booked it
 * first, a certificado) is free, and its mail then finds the row.
 *
 * **A name is the list's ticker** ({@link namesTheListSettles}) when every trade of it that waits is matched, all to one.
 * `tickerFromFundName` ranks it: under the person's answer and the ticker a name has on file, over the broker's
 * positions, catalog and dividend mails, which speak of a name and not of the trade. So it says which of several
 * tickers they print it is; when they print only another one, nobody is believed and the person is asked.
 */
import type { BrokerCatalogBroker, BrokerListedTradesApplyDetails, BrokerListedTradesPayload, BrokerNotification } from "nw-tracker-contracts";
import { bookedTradesOfMails, isNamedTrade, mailsOfTradesOnFile, type NamedTrade } from "./brokerBookedTrades.js";
import { brokerInstrumentNameKey, symbolKey } from "./brokerInstruments.js";
import { brokerNotificationIsBookable, notificationChileYmd } from "./brokerNotifications.js";
import { db } from "./db.js";
import { roundToMinorIn, toMinorIn } from "./displayUnits.js";
import { requireAt } from "./requireAt.js";

type Broker = BrokerCatalogBroker;

/** The fewest decimals a mail states its shares to: a count printed with fewer lost its last zeros. */
const MAIL_SHARE_DECIMALS = 4;

/** A decimal string as a whole number of its `decimals`-th place, rounded half up. */
function scaled(value: string, decimals: number): bigint {
  const [whole = "", fraction = ""] = value.split(".");
  const kept = BigInt(whole + fraction.slice(0, decimals).padEnd(decimals, "0"));
  return (fraction[decimals] ?? "0") >= "5" ? kept + 1n : kept;
}

/** Whether a mail that prints `printed` shares may be of a fill of `listed`: equal at the mail's own decimals. */
export function sharesAsPrinted(printed: string, listed: string): boolean {
  const decimals = Math.max(printed.split(".")[1]?.length ?? 0, MAIL_SHARE_DECIMALS);
  return scaled(printed, decimals) === scaled(listed, decimals);
}

/** Keeps a read of the list: the newest read of each trade stands. */
export function applyBrokerListedTrades(payload: BrokerListedTradesPayload): BrokerListedTradesApplyDetails {
  const { broker, trades } = payload;
  const read_at = new Date(payload.read_at).toISOString();
  const known = db.prepare(`SELECT 1 FROM broker_listed_trades WHERE broker = ? AND list_id = ?`);
  const upsert = db.prepare(
    `INSERT INTO broker_listed_trades (broker, list_id, kind, symbol, traded_on, amount_minor, currency, units, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (broker, list_id) DO UPDATE SET kind = excluded.kind, symbol = excluded.symbol, traded_on = excluded.traded_on, amount_minor = excluded.amount_minor,
       currency = excluded.currency, units = excluded.units, read_at = excluded.read_at WHERE excluded.read_at >= broker_listed_trades.read_at`
  );
  let added = 0;
  for (const t of trades) {
    if (known.get(broker, t.list_id) == null) added += 1;
    upsert.run(broker, t.list_id, t.kind, t.ticker, t.occurred_on, toMinorIn(t.amount, t.currency), t.currency, t.units, read_at);
  }
  db.prepare(`INSERT INTO broker_listed_trade_reads (broker, read_at) VALUES (?, ?) ON CONFLICT (broker) DO UPDATE SET read_at = MAX(read_at, excluded.read_at)`).run(broker, read_at);
  return { broker, trades: trades.length, new_trades: added };
}

type ListedRow = { list_id: string; symbol: string; units: string };
type Matchable = NamedTrade & { amount: number; units: string; currency: string };

const isMatchable = (n: BrokerNotification): n is Matchable => isNamedTrade(n) && brokerNotificationIsBookable(n) && n.amount != null && n.units != null && n.currency != null;

/** The listed trade each named trade mail of a batch is, by Message-ID, booked mails included. */
function matchedTrades(broker: Broker, batch: readonly BrokerNotification[]): Map<string, ListedRow> {
  const alike = new Map<string, Matchable[]>();
  for (const n of batch.filter(isMatchable)) {
    const key = JSON.stringify([n.kind, notificationChileYmd(n), roundToMinorIn(n.amount, n.currency), n.currency]);
    alike.set(key, [...(alike.get(key) ?? []), n]);
  }
  const listedOf = db.prepare(`SELECT list_id, symbol, units FROM broker_listed_trades WHERE broker = ? AND kind = ? AND traded_on = ? AND amount_minor = ? AND currency = ? ORDER BY list_id`);
  const matched = new Map<string, ListedRow>();
  for (const mails of alike.values()) {
    const first = requireAt(mails, 0, "a trade mail");
    const day = notificationChileYmd(first);
    const listed = listedOf.all(broker, first.kind, day, roundToMinorIn(first.amount, first.currency), first.currency) as ListedRow[];
    const seen = new Set<Matchable>();
    for (const mail of mails) {
      if (seen.has(mail)) continue;
      // Everything that may be each other: the mails and the listed trades their shares join.
      let mine: Matchable[] = [mail];
      let theirs: ListedRow[] = [];
      for (let size = -1; size !== mine.length + theirs.length; ) {
        size = mine.length + theirs.length;
        theirs = listed.filter((t) => mine.some((m) => sharesAsPrinted(m.units, t.units)));
        mine = mails.filter((m) => m === mail || theirs.some((t) => sharesAsPrinted(m.units, t.units)));
      }
      for (const m of mine) seen.add(m);
      const ids = new Set(mine.map((m) => m.message_id));
      // One listed trade less for each row on file that another mail, not among these, was booked as.
      for (const t of new Map(theirs.map((t) => [t.symbol, t])).values()) {
        let others = mailsOfTradesOnFile(broker, { kind: first.kind, symbol: t.symbol, day, amount: first.amount, currency: first.currency, units: t.units }).filter((id) => !ids.has(id)).length;
        theirs = theirs.filter((x) => x.symbol !== t.symbol || others-- <= 0);
      }
      if (theirs.length !== mine.length || new Set(theirs.map((t) => symbolKey(t.symbol))).size !== 1) continue;
      const inOrder = [...mine].sort((a, b) => (a.message_id < b.message_id ? -1 : 1));
      for (const [i, m] of inOrder.entries()) matched.set(m.message_id, requireAt(theirs, i, "the mail's listed trade"));
    }
  }
  return matched;
}

/**
 * Keeps which listed trade each mail of a batch is, decided again on each send of the whole set, so that neither the
 * order of the mails and the list nor a repeat changes it. A mail no longer sent keeps its trade.
 */
export function recordListedTradesOfMails(broker: Broker, batch: readonly BrokerNotification[]): void {
  const matched = matchedTrades(broker, batch);
  const free = db.prepare(`UPDATE broker_listed_trades SET message_id = NULL, name_key = NULL WHERE broker = ? AND message_id = ?`);
  const keep = db.prepare(`UPDATE broker_listed_trades SET message_id = ?, name_key = ? WHERE broker = ? AND list_id = ?`);
  const trades = batch.filter(isMatchable);
  for (const n of trades) free.run(broker, n.message_id);
  for (const n of trades) {
    const trade = matched.get(n.message_id);
    if (trade != null) keep.run(n.message_id, brokerInstrumentNameKey(n.fund_name), broker, trade.list_id);
  }
}

/** The ticker the list states for a mail's own trade; null while none is matched ({@link recordListedTradesOfMails}). */
export function listedSymbolOfMail(broker: Broker, messageId: string): string | null {
  return (db.prepare(`SELECT symbol FROM broker_listed_trades WHERE broker = ? AND message_id = ?`).get(broker, messageId) as { symbol: string } | undefined)?.symbol ?? null;
}

/** Every ticker the list states a trade of a name as: of the mails on file and, before they are kept, of `batch`. */
export function listedSymbolsForFundName(broker: Broker, fundName: string, batch: readonly BrokerNotification[] = []): string[] {
  const key = brokerInstrumentNameKey(fundName);
  const onFile = db.prepare(`SELECT DISTINCT symbol FROM broker_listed_trades WHERE broker = ? AND name_key = ? ORDER BY symbol`).all(broker, key) as { symbol: string }[];
  const ofName = batch.filter((n) => n.fund_name != null && brokerInstrumentNameKey(n.fund_name) === key);
  const matched = ofName.length === 0 ? new Map<string, ListedRow>() : matchedTrades(broker, batch);
  return [...new Set([...onFile.map((r) => r.symbol), ...ofName.flatMap((n) => matched.get(n.message_id)?.symbol ?? [])])];
}

/** The names of a batch whose waiting trades the list states every one, all of one ticker, by name key. */
export function namesTheListSettles(broker: Broker, batch: readonly BrokerNotification[]): Map<string, string> {
  const booked = bookedTradesOfMails(broker, batch);
  const matched = matchedTrades(broker, batch);
  const said = new Map<string, (string | null)[]>();
  for (const n of batch) {
    if (!isMatchable(n) || booked.has(n.message_id)) continue;
    const key = brokerInstrumentNameKey(n.fund_name);
    said.set(key, [...(said.get(key) ?? []), matched.get(n.message_id)?.symbol ?? null]);
  }
  return new Map(
    [...said].flatMap(([key, symbols]): [string, string][] => {
      const [symbol] = symbols;
      return symbol != null && symbols.every((s) => s != null && symbolKey(s) === symbolKey(symbol)) ? [[key, symbol]] : [];
    })
  );
}

/** Remembers that a trade of a name was booked with nothing but the list to say its ticker. */
export function recordBookedByListAlone(broker: Broker, fundName: string): void {
  db.prepare(`UPDATE broker_listed_trades SET booked_alone = 1 WHERE broker = ? AND name_key = ?`).run(broker, brokerInstrumentNameKey(fundName));
}

/** Whether a name's trades rest on the list, which says `symbol`, alone. */
export function bookedByListAlone(broker: Broker, fundName: string, symbol: string): boolean {
  const rows = db.prepare(`SELECT DISTINCT symbol FROM broker_listed_trades WHERE broker = ? AND name_key = ? AND booked_alone = 1`).all(broker, brokerInstrumentNameKey(fundName)) as { symbol: string }[];
  return rows.some((r) => symbolKey(r.symbol) === symbolKey(symbol));
}

/** A trade is mailed when it is executed, and its list may show it a little later: a read sooner than this is read once more. */
const LISTED_WITHIN_MS = 60 * 60_000;

/** Whether the list should be read for a waiting trade: not once a read late enough to show it has been compared. */
export function listedTradesDue(broker: Broker, n: Pick<BrokerNotification, "message_id" | "occurred_at">): boolean {
  if (listedSymbolOfMail(broker, n.message_id) != null) return false;
  const last = db.prepare(`SELECT read_at FROM broker_listed_trade_reads WHERE broker = ?`).get(broker) as { read_at: string } | undefined;
  return last == null || Date.parse(last.read_at) < Date.parse(n.occurred_at) + LISTED_WITHIN_MS;
}
