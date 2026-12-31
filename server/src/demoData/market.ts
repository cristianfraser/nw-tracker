/**
 * Market data for the synthetic databases. Two sources, one reader:
 *
 * - `real` (the hosted demo): `loadDemoRealMarket` filled the tables from Yahoo, the Banco Central
 *   and AFP UNO before generation; nothing here writes prices.
 * - `synthetic` (offline runs, CI): `writeSyntheticMarket` writes era-shaped series for every table
 *   the person's documents need (fx, UF, UTM, IPC, equity closes, the AFP fund values).
 *
 * The simulation only ever reads prices back from the database (`MarketReader`), so a holding is
 * valued by the generator exactly as the app values it.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { db } from "../db.js";
import { storedPairRate } from "../rates.js";
import { isChileBankDay, isWeekendYmd } from "../marketHolidays.js";
import { banksAlwaysClosed } from "../observadoRule.js";
import { equityMarketKind, equityQuoteCurrency } from "../equityQuote.js";
import { setInstrumentIssuer } from "../instrumentIssuers.js";
import { listBenchmarkEquityTickers } from "../benchmarkLevels.js";
import { insertEquityDividendsIfMissing } from "../equityDividends.js";
import { registerInstrument, type InstrumentFacts, type MarketQuoteCurrency, type MarketSymbolKind } from "../marketSymbols.js";
import { upsertSpAfpFundUnits, type SpAfpFundUnitRow } from "../spAfpFundUnits.js";
import { stream } from "./rng.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { BCENTRAL_IPC_FOOD_FIRST_MONTH, IPC_FOOD_DIVISION } from "../bcentralSeries.js";
import { addMonths, monthsBetween, BTC_TICKER, DEMO_PERSON, ETH_TICKER, type Month, type Person, type Ymd } from "./person.js";
import { isMarketTradingDay, requireMarket } from "../marketSession.js";

/**
 * An instrument the synthetic databases hold, with the facts the generator declares for it
 * (`market_symbols`, source `declared`): the synthetic path never asks a provider, and the
 * real-market loader cross-checks each declaration against Yahoo's statement (`demoRealMarket.ts`).
 */
export type DemoInstrument = {
  ticker: string;
  firstUse: Ymd;
  market_kind: MarketSymbolKind;
  quote_currency: MarketQuoteCurrency;
  display_symbol: string;
  name: string;
  instrument_type: string;
  /** A short company name for a listing whose display symbol is a bare code: the account reads «Samsung (005930)». */
  shortName?: string;
  /** The exchange's trading unit: a Tokyo share trades in 100s, a Hong Kong one in its board lot (default 1). */
  boardLot?: number;
  /**
   * The instrument's ISIN, a public fact looked up 2026-12-18 (issuer pages, justETF, exchange
   * listings): the US estate-tax meter decides situs from its country. Absent only where none was
   * confirmed (the Santiago IPSA ETF) and for coins, which have none.
   */
  isin?: string;
  /**
   * The issuer's head office, as a DJ 1929 dividend row prints it (`instrument_issuers`): the
   * issuer's published address as the author recalls it (SPY's as Fintual's file prints it, its ZIP
   * code corrected), not looked up one by one. Only the US payers carry one.
   */
  issuer?: { domicile: string; city: string };
  /**
   * What the SEC's EDGAR states about the issuer (`sec_issuers` / `sec_tickers`, read on the real
   * server by `security.issuers`): the registrant's CIK and state of incorporation, or the fund
   * list. Public facts read from EDGAR's files on 2026-12-21. The estate-tax meter needs them for
   * every stock under a US ISIN, so the synthetic databases declare them.
   */
  sec?: { cik: number; registrant: string; incorporation: string } | { cik: number; registrant: string; fund: true };
};

const us = (
  ticker: string,
  firstUse: Ymd,
  name: string,
  instrument_type: "EQUITY" | "ETF",
  isin: string,
  issuer: { domicile: string; city: string },
  sec: NonNullable<DemoInstrument["sec"]>
): DemoInstrument => ({
  ticker,
  firstUse,
  market_kind: "nyse",
  quote_currency: "usd",
  display_symbol: ticker,
  name,
  instrument_type,
  isin,
  issuer,
  sec,
});

/** Every ticker the person holds, with the first day the story needs its price and its declared facts. */
export const DEMO_TICKERS: DemoInstrument[] = [
  us("SPY", "2018-05-01", "SPDR S&P 500 ETF Trust", "ETF", "US78462F1030", { domicile: "State Street Bank and Trust Company One Lincoln Street Boston, MA 02111 USA", city: "Boston" }, { cik: 884394, registrant: "SPDR S&P 500 ETF TRUST", incorporation: "NY" }),
  us("AAPL", "2019-03-01", "Apple Inc.", "EQUITY", "US0378331005", { domicile: "One Apple Park Way, Cupertino, CA 95014 USA", city: "Cupertino" }, { cik: 320193, registrant: "Apple Inc.", incorporation: "CA" }),
  us("AMD", "2019-07-01", "Advanced Micro Devices, Inc.", "EQUITY", "US0079031078", { domicile: "2485 Augustine Drive, Santa Clara, CA 95054 USA", city: "Santa Clara" }, { cik: 2488, registrant: "ADVANCED MICRO DEVICES INC", incorporation: "DE" }),
  us("MSFT", "2020-04-01", "Microsoft Corporation", "EQUITY", "US5949181045", { domicile: "One Microsoft Way, Redmond, WA 98052 USA", city: "Redmond" }, { cik: 789019, registrant: "MICROSOFT CORP", incorporation: "WA" }),
  us("ZM", "2020-10-01", "Zoom Communications, Inc.", "EQUITY", "US98980L1017", { domicile: "55 Almaden Boulevard, San Jose, CA 95113 USA", city: "San Jose" }, { cik: 1585521, registrant: "Zoom Communications, Inc.", incorporation: "DE" }),
  us("NVDA", "2021-03-01", "NVIDIA Corporation", "EQUITY", "US67066G1040", { domicile: "2788 San Tomas Expressway, Santa Clara, CA 95051 USA", city: "Santa Clara" }, { cik: 1045810, registrant: "NVIDIA CORP", incorporation: "DE" }),
  us("INTC", "2021-04-01", "Intel Corporation", "EQUITY", "US4581401001", { domicile: "2200 Mission College Boulevard, Santa Clara, CA 95054 USA", city: "Santa Clara" }, { cik: 50863, registrant: "INTEL CORP", incorporation: "DE" }),
  us("OILK", "2026-05-01", "ProShares K-1 Free Crude Oil ETF", "ETF", "US74347G8042", { domicile: "7272 Wisconsin Avenue, Bethesda, MD 20814 USA", city: "Bethesda" }, { cik: 1174610, registrant: "ProShares Trust", fund: true }),
  us("LNG", "2026-05-01", "Cheniere Energy, Inc.", "EQUITY", "US16411R2085", { domicile: "845 Texas Avenue, Houston, TX 77002 USA", city: "Houston" }, { cik: 3570, registrant: "Cheniere Energy, Inc.", incorporation: "DE" }),
  us("SGOV", "2024-05-01", "iShares 0-3 Month Treasury Bond ETF", "ETF", "US46436E7186", { domicile: "400 Howard Street, San Francisco, CA 94105 USA", city: "San Francisco" }, { cik: 1100663, registrant: "iShares Trust", fund: true }),
  {
    ticker: "CFIETFIPSA.SN",
    firstUse: "2025-06-01",
    market_kind: "santiago",
    quote_currency: "clp",
    display_symbol: "CFIETFIPSA",
    name: "ETF IPSA",
    instrument_type: "ETF",
  },
  // The Irish UCITS ETFs on the LSE's USD lines, held at IBKR as a Chilean resident (2023-05 → 2024-03).
  { ticker: "CSPX.L", firstUse: "2023-05-01", market_kind: "london", quote_currency: "usd", display_symbol: "CSPX", name: "iShares Core S&P 500 UCITS ETF USD (Acc)", instrument_type: "ETF", isin: "IE00B5BMR087" },
  { ticker: "VWRA.L", firstUse: "2023-05-01", market_kind: "london", quote_currency: "usd", display_symbol: "VWRA", name: "Vanguard FTSE All-World UCITS ETF USD Accumulation", instrument_type: "ETF", isin: "IE00BK5BQT80" },
  // The memory play (2025-06, at IBKR): the two Korean memory makers on the Korea Exchange, in won.
  { ticker: "000660.KS", firstUse: "2025-06-01", market_kind: "seoul", quote_currency: "krw", display_symbol: "000660", shortName: "SK hynix", name: "SK hynix Inc.", instrument_type: "EQUITY", isin: "KR7000660001" },
  { ticker: "005930.KS", firstUse: "2025-06-01", market_kind: "seoul", quote_currency: "krw", display_symbol: "005930", shortName: "Samsung", name: "Samsung Electronics Co., Ltd.", instrument_type: "EQUITY", isin: "KR7005930003" },
  // The rest of the chip play (2025-09 → 12, at IBKR): chip equipment in Tokyo and the foundry in Hong Kong, in board lots.
  { ticker: "8035.T", firstUse: "2025-09-01", market_kind: "tokyo", quote_currency: "jpy", display_symbol: "8035", shortName: "Tokyo Electron", name: "Tokyo Electron Limited", instrument_type: "EQUITY", boardLot: 100, isin: "JP3571400005" },
  { ticker: "6857.T", firstUse: "2025-09-01", market_kind: "tokyo", quote_currency: "jpy", display_symbol: "6857", shortName: "Advantest", name: "Advantest Corporation", instrument_type: "EQUITY", boardLot: 100, isin: "JP3122400009" },
  { ticker: "0981.HK", firstUse: "2025-09-01", market_kind: "hong_kong", quote_currency: "hkd", display_symbol: "0981", shortName: "SMIC", name: "Semiconductor Manufacturing International Corporation", instrument_type: "EQUITY", boardLot: 500, isin: "KYG8020E1199" },
  { ticker: BTC_TICKER, firstUse: "2018-06-01", market_kind: "crypto24", quote_currency: "usd", display_symbol: BTC_TICKER, name: "Bitcoin USD", instrument_type: "CRYPTOCURRENCY" },
  { ticker: ETH_TICKER, firstUse: "2020-06-01", market_kind: "crypto24", quote_currency: "usd", display_symbol: ETH_TICKER, name: "Ethereum USD", instrument_type: "CRYPTOCURRENCY" },
];

/** The declared facts of a demo instrument, as `registerInstrument` takes them. */
export function demoInstrumentFacts(i: DemoInstrument): InstrumentFacts {
  return {
    quote_currency: i.quote_currency,
    market_kind: i.market_kind,
    exchange: null,
    name: i.name,
    instrument_type: i.instrument_type,
    display_symbol: i.display_symbol,
    isin: i.isin ?? null,
  };
}

/**
 * Registers the declared facts of `tickers` (default: every demo instrument), source `declared`.
 * A ticker without a declaration throws: the synthetic databases hold nothing undeclared.
 */
export function declareDemoInstruments(tickers: readonly string[] = DEMO_TICKERS.map((t) => t.ticker)): void {
  for (const ticker of tickers) {
    const i = DEMO_TICKERS.find((t) => t.ticker === ticker);
    if (!i) throw new Error(`demo: ${ticker} has no declared instrument facts (DEMO_TICKERS in demoData/market.ts)`);
    registerInstrument(ticker, demoInstrumentFacts(i), "declared");
  }
}

/**
 * Writes the declared issuer address of each of `tickers` that has one (`instrument_issuers`): a
 * generator step, never the market loader's (the market publish refuses a table outside its list).
 */
export function declareDemoIssuers(tickers: readonly string[]): void {
  const secIssuer = db.prepare(
    `INSERT OR REPLACE INTO sec_issuers (cik, name, entity_type, sic_description, incorporation_code, incorporation_description, business_location, foreign_forms, fetched_at, read_at)
     VALUES (?, ?, NULL, NULL, ?, ?, ?, 0, ?, ?)`
  );
  const secTicker = db.prepare(
    `INSERT OR REPLACE INTO sec_tickers (symbol, cik, exchange, fund, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (const ticker of tickers) {
    const declared = DEMO_TICKERS.find((t) => t.ticker === ticker);
    if (declared?.issuer) setInstrumentIssuer(ticker, declared.issuer.domicile, declared.issuer.city);
    const sec = declared?.sec;
    if (!sec) continue;
    if ("fund" in sec) {
      secTicker.run(ticker, sec.cik, null, 1, DEMO_SEC_READ_AT, DEMO_SEC_READ_AT);
    } else {
      secIssuer.run(sec.cik, sec.registrant, sec.incorporation, sec.incorporation, sec.incorporation, DEMO_SEC_READ_AT, DEMO_SEC_READ_AT);
      secTicker.run(ticker, sec.cik, "NYSE", 0, DEMO_SEC_READ_AT, DEMO_SEC_READ_AT);
    }
  }
}

/** When the declared SEC facts were read (a fixed instant: the synthetic databases are reproducible). */
const DEMO_SEC_READ_AT = "2026-12-21T00:00:00.000Z";

/* ------------------------------- synthetic -------------------------------------- */

type Anchor = [Ymd, number];

/** Split-adjusted USD levels, roughly the decade's shape (real runs use the real closes). */
const EQUITY_ANCHORS: Record<string, readonly Anchor[]> = {
  SPY: [["2015-01-01", 205], ["2016-02-10", 185], ["2018-01-26", 285], ["2018-12-24", 235], ["2020-02-19", 338], ["2020-03-23", 222], ["2021-12-31", 475], ["2022-10-12", 357], ["2023-12-31", 475], ["2024-12-31", 588], ["2025-04-08", 496], ["2025-12-31", 680], ["2026-12-31", 700]],
  AAPL: [["2015-01-01", 27], ["2016-05-12", 22], ["2018-10-03", 56], ["2019-01-03", 35], ["2019-12-31", 72], ["2020-03-23", 56], ["2021-12-31", 177], ["2023-01-05", 125], ["2023-12-31", 192], ["2024-12-26", 259], ["2025-04-08", 172], ["2025-12-31", 265], ["2026-12-31", 275]],
  AMD: [["2015-01-01", 2.7], ["2016-01-20", 1.8], ["2018-09-13", 32], ["2019-07-15", 33], ["2020-03-16", 39], ["2020-12-31", 92], ["2021-11-30", 158], ["2022-10-13", 56], ["2024-03-07", 211], ["2025-04-08", 78], ["2025-10-31", 255], ["2026-12-31", 245]],
  MSFT: [["2015-01-01", 46], ["2016-02-10", 49], ["2018-12-24", 94], ["2020-02-10", 188], ["2020-03-16", 135], ["2021-11-19", 343], ["2022-11-03", 214], ["2024-07-05", 467], ["2025-04-08", 354], ["2025-10-28", 540], ["2026-12-31", 520]],
  ZM: [["2019-04-18", 62], ["2020-01-02", 69], ["2020-10-19", 559], ["2021-02-16", 400], ["2022-05-11", 82], ["2022-12-31", 68], ["2024-12-31", 82], ["2026-12-31", 88]],
  NVDA: [["2015-01-01", 0.5], ["2016-01-20", 0.6], ["2018-10-01", 7.2], ["2018-12-24", 3.2], ["2020-03-16", 4.9], ["2020-12-31", 13], ["2021-03-15", 13.5], ["2021-11-29", 33], ["2022-10-13", 11.2], ["2023-05-26", 39], ["2024-02-15", 73], ["2024-06-18", 135], ["2025-01-06", 149], ["2025-04-08", 97], ["2025-10-29", 207], ["2026-12-31", 215]],
  INTC: [["2015-01-01", 36], ["2016-02-11", 28], ["2018-04-30", 52], ["2020-01-24", 68], ["2021-04-20", 64], ["2022-10-13", 25], ["2023-12-27", 50], ["2024-08-05", 19.5], ["2025-04-08", 18.5], ["2025-09-30", 34], ["2026-12-31", 38]],
  OILK: [["2020-04-21", 18], ["2022-06-08", 52], ["2023-06-30", 42], ["2025-12-31", 38], ["2026-05-12", 61], ["2026-06-23", 42], ["2026-12-31", 41]],
  LNG: [["2015-01-01", 70], ["2016-02-11", 30], ["2020-03-18", 28], ["2022-10-14", 175], ["2024-12-31", 215], ["2026-05-12", 255], ["2026-12-31", 290]],
  // A T-bill ETF: flat (its interest is paid out monthly).
  SGOV: [["2020-05-26", 100.1], ["2026-12-31", 100.5]],
  // The LSE's USD lines of the Irish UCITS ETFs (accumulating; Yahoo's closes, rounded): the S&P 500 and the all-world.
  "CSPX.L": [["2023-01-03", 400], ["2023-05-02", 425], ["2023-10-27", 420], ["2023-12-29", 475], ["2024-03-12", 542], ["2024-12-31", 629], ["2025-04-08", 530], ["2025-12-31", 739], ["2026-11-10", 810], ["2026-12-31", 815]],
  "VWRA.L": [["2023-01-03", 97], ["2023-05-02", 104], ["2023-10-27", 100], ["2023-12-29", 112], ["2024-03-12", 126], ["2024-12-31", 139], ["2025-04-08", 120], ["2025-12-31", 171], ["2026-11-10", 187], ["2026-12-31", 189]],
  // The IPSA ETF in pesos (listed 2025-05; the Bolsa de Santiago's closes, rounded).
  "CFIETFIPSA.SN": [["2025-05-12", 1_008], ["2025-06-18", 978], ["2025-09-01", 1_081], ["2025-12-19", 1_252], ["2026-01-28", 1_408], ["2026-03-04", 1_266], ["2026-05-15", 1_255], ["2026-09-02", 1_395], ["2026-11-06", 1_281], ["2026-12-31", 1_300]],
  // The Korean memory makers in won (Yahoo's closes, rounded).
  "000660.KS": [["2025-01-02", 172_000], ["2025-04-09", 165_000], ["2025-06-30", 295_000], ["2025-09-30", 360_000], ["2025-11-03", 620_000], ["2025-12-31", 650_000], ["2026-12-10", 1_268_000], ["2026-12-31", 1_160_000]],
  "005930.KS": [["2025-01-02", 53_000], ["2025-04-09", 54_000], ["2025-06-30", 60_000], ["2025-09-30", 83_000], ["2025-11-03", 110_000], ["2025-12-31", 120_000], ["2026-12-10", 186_900], ["2026-12-31", 172_000]],
  // Tokyo in yen, Hong Kong in Hong Kong dollars (Yahoo's closes, rounded).
  "8035.T": [["2025-01-06", 4_870], ["2025-04-09", 3_480], ["2025-06-30", 5_540], ["2025-09-30", 5_270], ["2025-11-04", 6_960], ["2025-12-30", 6_860], ["2026-03-02", 8_710], ["2026-06-01", 10_610], ["2026-09-01", 11_000], ["2026-12-01", 8_600], ["2026-12-31", 7_800]],
  "6857.T": [["2025-01-06", 9_300], ["2025-04-09", 5_190], ["2025-06-30", 10_660], ["2025-09-30", 14_650], ["2025-11-04", 21_780], ["2025-12-30", 19_640], ["2026-03-02", 25_800], ["2026-06-01", 25_680], ["2026-09-01", 33_380], ["2026-12-01", 28_060], ["2026-12-31", 25_700]],
  "0981.HK": [["2025-01-02", 29], ["2025-04-09", 43.25], ["2025-06-30", 44.7], ["2025-09-30", 79.55], ["2025-11-03", 72.85], ["2025-12-30", 72.5], ["2026-03-02", 64.6], ["2026-06-01", 79.45], ["2026-09-01", 68.85], ["2026-12-01", 53.3], ["2026-12-31", 50.85]],
  [BTC_TICKER]: [["2015-01-01", 315], ["2016-01-01", 430], ["2017-12-17", 19_100], ["2018-12-15", 3_250], ["2019-06-26", 12_900], ["2020-03-12", 4_900], ["2021-04-14", 63_500], ["2021-07-20", 29_800], ["2021-11-08", 67_500], ["2022-11-21", 15_800], ["2024-03-14", 73_000], ["2024-12-17", 106_000], ["2025-04-08", 77_000], ["2025-10-06", 124_000], ["2026-12-31", 110_000]],
  [ETH_TICKER]: [["2018-01-13", 1_400], ["2018-12-15", 85], ["2020-03-12", 110], ["2021-05-12", 4_200], ["2021-07-20", 1_800], ["2021-11-08", 4_800], ["2022-06-18", 990], ["2024-03-12", 4_050], ["2025-04-08", 1_450], ["2025-08-24", 4_900], ["2026-12-31", 3_800]],
};

const FX_ANCHORS: readonly Anchor[] = [
  ["2015-01-01", 607], ["2016-01-20", 722], ["2016-12-31", 669], ["2017-12-31", 615], ["2018-12-31", 694], ["2019-11-28", 828], ["2020-03-19", 867], ["2020-12-31", 711], ["2021-11-30", 830], ["2022-07-14", 1_040], ["2022-12-31", 855], ["2023-12-31", 877], ["2024-09-06", 945], ["2024-12-31", 994], ["2025-12-31", 935], ["2026-12-31", 925],
];
/** Units per dollar of each Yahoo dollar pair a held instrument converts through (`KRW=X`, `JPY=X`, `HKD=X`; rounded). */
const USD_PAIR_ANCHORS: Record<string, readonly Anchor[]> = {
  krw: [["2015-01-01", 1_100], ["2016-02-25", 1_238], ["2018-04-02", 1_055], ["2020-03-19", 1_285], ["2021-01-04", 1_085], ["2022-10-24", 1_440], ["2023-12-29", 1_288], ["2024-12-30", 1_472], ["2025-06-30", 1_352], ["2025-12-31", 1_440], ["2026-12-31", 1_430]],
  jpy: [["2015-01-01", 120], ["2016-06-24", 102], ["2018-12-31", 110], ["2020-03-23", 111], ["2021-01-06", 103], ["2022-10-21", 151], ["2023-01-16", 128], ["2024-07-10", 161], ["2024-09-16", 140], ["2025-01-10", 158], ["2025-04-21", 141], ["2025-12-31", 157], ["2026-12-31", 155]],
  // The peg's band (7,75–7,85).
  hkd: [["2015-01-01", 7.755], ["2018-06-29", 7.848], ["2020-06-30", 7.75], ["2023-04-28", 7.85], ["2025-05-02", 7.752], ["2025-06-30", 7.85], ["2025-09-30", 7.783], ["2026-12-31", 7.78]],
};
/** Past the last anchor the UF stands still, which it never does: keep one ahead of today. */
const UF_ANCHORS: readonly Anchor[] = [
  ["2015-01-01", 24_627], ["2016-01-01", 25_629], ["2017-01-01", 26_348], ["2018-01-01", 26_799], ["2019-01-01", 27_565], ["2020-01-01", 28_310], ["2021-01-01", 29_070], ["2022-01-01", 30_996], ["2023-01-01", 35_110], ["2024-01-01", 36_789], ["2025-01-01", 38_419], ["2026-01-01", 39_730], ["2027-01-01", 40_900], ["2028-01-01", 42_100], ["2029-01-01", 43_300], ["2030-01-01", 44_600],
];
const UTM_ANCHORS: readonly Anchor[] = [
  ["2015-01-01", 43_068], ["2016-01-01", 44_955], ["2017-01-01", 46_183], ["2018-01-01", 46_972], ["2019-01-01", 48_353], ["2020-01-01", 49_673], ["2021-01-01", 51_029], ["2022-01-01", 54_171], ["2023-01-01", 61_769], ["2024-01-01", 64_666], ["2025-01-01", 67_429], ["2026-01-01", 69_751], ["2027-01-01", 72_000], ["2028-01-01", 74_100], ["2029-01-01", 76_300], ["2030-01-01", 78_500],
];

/** Daily noise of a ticker that does not move like a stock (default: 0,8 %, 2 % for a coin). */
const TICKER_NOISE_SD: Record<string, number> = { SGOV: 0.0003 };

function daysSinceEpoch(d: Ymd): number {
  return Date.parse(`${d}T00:00:00Z`) / 86_400_000;
}

/** Log-linear interpolation between anchors; flat outside them. */
export function anchorValue(anchors: readonly Anchor[], d: Ymd): number {
  const t = daysSinceEpoch(d);
  if (t <= daysSinceEpoch(anchors[0]![0])) return anchors[0]![1];
  for (let i = 1; i < anchors.length; i++) {
    const [d1, p1] = anchors[i]!;
    const t1 = daysSinceEpoch(d1);
    if (t <= t1) {
      const [d0, p0] = anchors[i - 1]!;
      const t0 = daysSinceEpoch(d0);
      const w = (t - t0) / (t1 - t0);
      return Math.exp(Math.log(p0) + w * (Math.log(p1) - Math.log(p0)));
    }
  }
  return anchors[anchors.length - 1]![1];
}

/**
 * Writes the synthetic market from `fromMonth` through `lastDay`: fx (CLP=X and the observado; EUR/USD
 * around 1,10 in `fx_rates` and EUR/CLP = USD/CLP × EUR/USD in `eur_daily`, so the two pairs agree),
 * UF daily, UTM and IPC monthly, weekday equity closes (BTC every day) with a little seeded noise,
 * the quarterly dividends of the benchmarks' tickers, and the AFP fund A values (Modelo from the committed snapshot, UNO synthetic from 2019-10).
 */
export function writeSyntheticMarket(person: Person, fromMonth: Month, lastDay: Ymd, modeloRows: SpAfpFundUnitRow[]): void {
  const seed = person.seed;
  const tickers = new Set([...person.brokerTickers, ...(person.btc ? [BTC_TICKER] : []), ...(person.eth ? [ETH_TICKER] : [])]);
  const insFx = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, ?)`);
  const insFxB = db.prepare(`INSERT OR REPLACE INTO fx_daily_bcentral (date, clp_per_usd) VALUES (?, ?)`);
  const insUf = db.prepare(`INSERT OR REPLACE INTO uf_daily (date, clp_per_uf) VALUES (?, ?)`);
  const insUtm = db.prepare(`INSERT OR REPLACE INTO utm_daily (date, utm_clp) VALUES (?, ?)`);
  const insIpc = db.prepare(`INSERT OR REPLACE INTO ipc_daily (date, ipc_index) VALUES (?, ?)`);
  const insIpcDivision = db.prepare(`INSERT OR REPLACE INTO ipc_division_monthly (division, date, ipc_index) VALUES (?, ?, ?)`);
  const insEq = db.prepare(`INSERT OR REPLACE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, ?)`);
  const insEurUsd = db.prepare(`INSERT OR REPLACE INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, ?, 'synthetic')`);
  const insEurClp = db.prepare(`INSERT OR REPLACE INTO eur_daily (date, clp_per_eur) VALUES (?, ?)`);
  const insUsdPair = db.prepare(`INSERT OR REPLACE INTO fx_rates (base, quote, date, mid, source) VALUES ('usd', ?, ?, ?, 'synthetic')`);
  // Every other currency a held instrument quotes in, as dollars per its Yahoo pair (`currencies.pair_base` usd).
  const quoted = new Set([...tickers].map((t) => equityQuoteCurrency(t)));
  const usdPairs = (db.prepare(`SELECT code FROM currencies WHERE pair_base = 'usd' AND pair_quote = code`).all() as { code: string }[])
    .map((r) => r.code)
    .filter((c) => quoted.has(c));
  const pairNoise = new Map(usdPairs.map((c) => [c, stream(seed, `market|usd${c}`)] as const));
  const fxNoise = stream(seed, "market|fx");
  const eurNoise = stream(seed, "market|eurusd");
  const start: Ymd = `${fromMonth}-01`;
  const ufEnd = addDaysIso(lastDay, 40);
  db.transaction(() => {
    for (let d = start; d <= ufEnd; d = addDaysIso(d, 1)) {
      insUf.run(d, Math.round(anchorValue(UF_ANCHORS, d) * 100) / 100);
      if (d > lastDay || isWeekendYmd(d)) continue;
      const fx = Math.round(anchorValue(FX_ANCHORS, d) * (1 + fxNoise.gauss() * 0.004) * 100) / 100;
      insFx.run(d, fx);
      // Banco Central publishes the observado on bank days only.
      if (isChileBankDay(d) && !banksAlwaysClosed(d)) insFxB.run(d, fx);
      const eurUsd = Math.round(1.1 * (1 + eurNoise.gauss() * 0.003) * 1e5) / 1e5;
      insEurUsd.run(d, eurUsd);
      insEurClp.run(d, Math.round(fx * eurUsd * 100) / 100);
      for (const c of usdPairs) {
        const anchors = USD_PAIR_ANCHORS[c];
        if (!anchors) throw new Error(`demo: no synthetic USD/${c.toUpperCase()} anchors (USD_PAIR_ANCHORS in demoData/market.ts)`);
        insUsdPair.run(c, d, Math.round(anchorValue(anchors, d) * (1 + pairNoise.get(c)!.gauss() * 0.003) * 1e4) / 1e4);
      }
    }
    for (let m = fromMonth; `${m}-01` <= ufEnd; m = addMonths(m, 1)) {
      insUtm.run(`${m}-01`, Math.round(anchorValue(UTM_ANCHORS, `${m}-01`)));
      const ipc = (anchorValue(UF_ANCHORS, `${m}-01`) / 35_110) * 100;
      insIpc.run(`${m}-01`, Math.round(ipc * 1e6) / 1e6);
      // Food (division 01) from its series' first month, a little above the total: ~2 % a year more.
      if (`${m}-01` >= BCENTRAL_IPC_FOOD_FIRST_MONTH) {
        const monthsIn = monthsBetween(BCENTRAL_IPC_FOOD_FIRST_MONTH.slice(0, 7), m);
        insIpcDivision.run(IPC_FOOD_DIVISION, `${m}-01`, Math.round(ipc * Math.pow(1.0017, monthsIn) * 1e6) / 1e6);
      }
    }
    for (const ticker of tickers) {
      const anchors = EQUITY_ANCHORS[ticker];
      if (!anchors) throw new Error(`demo: no synthetic price anchors for ${ticker}`);
      const noise = stream(seed, `market|${ticker}`);
      const kind = equityMarketKind(ticker);
      const currency = equityQuoteCurrency(ticker);
      const sd = TICKER_NOISE_SD[ticker] ?? (requireMarket(kind).session_source === "always" ? 0.02 : 0.008);
      // Each market's own trading days (a coin every day).
      const tradesOn = (d: Ymd): boolean => isMarketTradingDay(kind, d);
      for (let d = start < anchors[0]![0] ? anchors[0]![0] : start; d <= lastDay; d = addDaysIso(d, 1)) {
        if (!tradesOn(d)) continue;
        insEq.run(ticker, d, Math.round(anchorValue(anchors, d) * (1 + noise.gauss() * sd) * 100) / 100, currency);
      }
    }
  })();
  writeSyntheticBenchmarkDividends(person, tickers, start, lastDay);
  upsertSpAfpFundUnits(modeloRows, { dryRun: false });
  upsertSpAfpFundUnits(syntheticUnoRows(lastDay), { dryRun: false });
}

/**
 * A total-return benchmark reads no level without its ticker's dividends: one a quarter, on the
 * first trading day of March, June, September and December (before the 8th, when the simulation
 * pays the person's), at the per-share amount the simulation pays.
 */
function writeSyntheticBenchmarkDividends(person: Person, tickers: ReadonlySet<string>, from: Ymd, lastDay: Ymd): void {
  const exDates = db.prepare(
    `SELECT MIN(trade_date) AS ex_date FROM equity_daily
     WHERE ticker = ? AND trade_date BETWEEN ? AND ? AND CAST(substr(trade_date, 6, 2) AS INTEGER) % 3 = 0
     GROUP BY substr(trade_date, 1, 7) ORDER BY ex_date`
  );
  for (const ticker of listBenchmarkEquityTickers()) {
    if (!tickers.has(ticker)) continue;
    const amount = person.dividendPerShareUsd[ticker];
    if (amount == null) throw new Error(`demo: no dividend per share for benchmark ticker ${ticker} (dividendPerShareUsd in demoData/person.ts)`);
    const rows = exDates.all(ticker, from, lastDay) as { ex_date: string }[];
    insertEquityDividendsIfMissing(ticker, rows.map((r) => ({ ex_date: r.ex_date, amount })));
  }
}

/** UNO fund A from its opening (2019-10-01), drifting ~6 %/yr with SPY-shaped wobbles. */
function syntheticUnoRows(lastDay: Ymd): SpAfpFundUnitRow[] {
  const rows: SpAfpFundUnitRow[] = [];
  const spy = EQUITY_ANCHORS.SPY!;
  const spy0 = anchorValue(spy, "2019-10-01");
  for (let d: Ymd = "2019-10-01"; d <= lastDay; d = addDaysIso(d, 1)) {
    const years = (daysSinceEpoch(d) - daysSinceEpoch("2019-10-01")) / 365.25;
    const v = 1_000 * Math.pow(1.035, years) * (0.55 + 0.45 * (anchorValue(spy, d) / spy0));
    rows.push({ afp: "uno", fund: "A", day: d, unit_value: Math.round(v * 100) / 100, provisional: false });
  }
  return rows;
}

/* --------------------------------- reader --------------------------------------- */

export type MarketReader = {
  fx(day: Ymd): number;
  /** Dollars per euro: the stored EUR/USD mid on or before `day`. */
  eurUsd(day: Ymd): number;
  /** Dollars per one unit of `currency` (a non-dollar quote currency of a held instrument): its stored mid on or before `day`. */
  usdPer(currency: string, day: Ymd): number;
  uf(day: Ymd): number;
  /** The UTM of a month. */
  utm(month: Month): number;
  /** Last stored close on or before `day` (USD). */
  close(ticker: string, day: Ymd): number;
  /** A fund series value on or before `day`. */
  fundUnit(seriesKey: string, day: Ymd): number;
};

export function dbMarketReader(): MarketReader {
  const closes = new Map<string, { d: string[]; c: number[] }>();
  const series = (ticker: string) => {
    let s = closes.get(ticker);
    if (!s) {
      const rows = db.prepare(`SELECT trade_date, close FROM equity_daily WHERE ticker = ? ORDER BY trade_date`).all(ticker) as {
        trade_date: string;
        close: number;
      }[];
      if (rows.length === 0) throw new Error(`demo: no closes for ${ticker}`);
      s = { d: rows.map((r) => r.trade_date), c: rows.map((r) => r.close) };
      closes.set(ticker, s);
    }
    return s;
  };
  const onOrBefore = (s: { d: string[]; c: number[] }, day: Ymd, label: string) => {
    let lo = 0;
    let hi = s.d.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s.d[mid]! <= day) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (found < 0) throw new Error(`demo: no ${label} on or before ${day}`);
    return s.c[found]!;
  };
  const fundCache = new Map<string, { d: string[]; c: number[] }>();
  return {
    fx(day) {
      const r = storedPairRate("usd", "clp", day)?.mid;
      if (r == null) throw new Error(`demo: no fx on or before ${day}`);
      return r;
    },
    eurUsd(day) {
      const r = storedPairRate("eur", "usd", day)?.mid;
      if (r == null) throw new Error(`demo: no EUR/USD on or before ${day}`);
      return r;
    },
    usdPer(currency, day) {
      const r = storedPairRate(currency, "usd", day)?.mid;
      if (r == null) throw new Error(`demo: no ${currency.toUpperCase()}/USD on or before ${day}`);
      return r;
    },
    uf(day) {
      const r = storedPairRate("uf", "clp", day)?.mid;
      if (r == null) throw new Error(`demo: no UF on or before ${day}`);
      return r;
    },
    utm(month) {
      const r = db.prepare(`SELECT utm_clp FROM utm_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`).get(`${month}-01`) as
        | { utm_clp: number }
        | undefined;
      if (!r) throw new Error(`demo: no UTM for ${month}`);
      return r.utm_clp;
    },
    close(ticker, day) {
      return onOrBefore(series(ticker), day, `${ticker} close`);
    },
    fundUnit(seriesKey, day) {
      let s = fundCache.get(seriesKey);
      if (!s) {
        const rows = db.prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = ? ORDER BY day`).all(seriesKey) as {
          day: string;
          unit_value: number;
        }[];
        s = { d: rows.map((r) => r.day), c: rows.map((r) => r.unit_value) };
        fundCache.set(seriesKey, s);
      }
      return onOrBefore(s, day, `${seriesKey} value`);
    },
  };
}

/** What the real-market loader fetches for the hosted demo. */
/** A demo ticker's board lot (the exchange's trading unit; 1 where any whole share trades). */
export function demoBoardLot(ticker: string): number {
  const row = DEMO_TICKERS.find((t) => t.ticker === ticker);
  if (!row) throw new Error(`demo market: ${ticker} is not a demo ticker`);
  return row.boardLot ?? 1;
}

/** The day the market holds a demo ticker's history from (its first use in the story). */
export function demoTickerFirstUse(ticker: string): Ymd {
  const row = DEMO_TICKERS.find((t) => t.ticker === ticker);
  if (!row) throw new Error(`demo market: ${ticker} is not a demo ticker`);
  return row.firstUse;
}

export function demoMarketSpec(today: Ymd = chileCalendarTodayYmd()): { fromMonth: Month; tickers: typeof DEMO_TICKERS; withAfp: boolean } {
  return { fromMonth: DEMO_PERSON.marketFromMonth(today), tickers: DEMO_TICKERS, withAfp: true };
}
