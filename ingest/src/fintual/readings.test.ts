import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AnswerNotKeptError } from "../paths.js";
import type { FintualGql } from "./gqlRequest.js";
import {
  balanceEnvelope,
  cashInterestsEnvelope,
  catalogEnvelope,
  holdingsEnvelope,
  listedTradesEnvelope,
  positionsEnvelope,
  readCashInterests,
  readCatalog,
  readPesoBalance,
  readPositions,
  readWalletBalance,
  readWalletList,
  walletListEnvelope,
  type FintualReadFrom,
} from "./readings.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-fintual-readings-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const usd = (amount: number) => ({ amount, currency: "USD" });
const interest = (id: number) => ({ id: String(id), date: "2097-10-31", createdAt: "2097-10-31T22:00:00-03:00", amount: 0.41 });
const LISTS = {
  stocksWalletCashInterests: [],
  stocksWalletDividends: [],
  stocksDomesticBankDeposits: [{ id: "3", capital: { amount: 95000, currency: "CLP" }, forexOrder: { id: "30", executedAt: "2097-10-02T02:30:00Z", foreignCapital: usd(100) } }],
  stocksWalletWithdrawals: [],
  stocksWalletAssetSubscriptionInstructions: [],
  stocksWalletAssetRedemptionInstructions: [],
  stocksWalletCashMergers: [],
  stocksWalletPartialCalls: [],
  stocksWalletCompensations: [],
  stocksPendingDomesticBankWithdrawals: [],
  stocksPendingDivestments: [],
  stocksUsdPaymentsPendingPayments: [],
  stocksWalletReturnOfCapitals: { returnOfCapitals: [] },
  stocksWalletAcatCashActivities: { cashInbounds: [], cashOutbounds: [], fees: [] },
  stocksWalletWarrantExerciseCashActivities: { fees: [], costs: [] },
};

/** Fintual's site over invented figures. */
const site: FintualGql = (operation, _query, variables) => {
  const answers: Record<string, () => unknown> = {
    NwTrackerStocksPositions: () => ({ stocksPositionsV2: { positions: [{ id: "1", shares: 1.123456789, asset: { id: "9", symbol: "ZZRD", name: "Vitest Reading Co" } }] } }),
    // A full first page, so the second is asked for.
    NwTrackerWalletCashInterests: () => ({ stocksWalletCashInterests: variables.offset === 0 ? Array.from({ length: 50 }, (_, i) => interest(i + 1)) : [interest(51)] }),
    NwTrackerStocksWallet: () => ({ stocksWallet: { id: "1", balance: usd(100), pendingAssetBuysAmount: 0, updatedAt: "2097-11-01T10:00:00Z" } }),
    NwTrackerCashBalance: () => ({ trxClCashBalance: { amountClp: "125000", error: null } }),
    NwTrackerWalletMovements: () => structuredClone(LISTS),
    StocksSearchAssets: () => ({ tailormadeSearchAssets: { assets: variables.search === "z" ? [{ id: "9", name: "Vitest Reading Co", symbol: "ZZRD", buyable: true }] : [] } }),
  };
  const answer = answers[operation];
  if (!answer) return Promise.reject(new Error(`no such query ${operation}`));
  return Promise.resolve(answer());
};
const noSite: FintualGql = () => Promise.reject(new Error("the site was asked"));

const some = <T>(read: T | null): T => {
  if (read === null) throw new Error("no reading");
  return read;
};

const ENVELOPES: Record<string, (from: FintualReadFrom) => Promise<unknown>> = {
  positions: async (from) => positionsEnvelope(some(await readPositions(from))),
  holdings: async (from) => holdingsEnvelope(some(await readPositions(from))),
  "cash interests": async (from) => cashInterestsEnvelope(some(await readCashInterests(from))),
  "dollar balance": async (from) => balanceEnvelope(some(await readWalletBalance(from)), "fintual-wallet-balance"),
  "peso balance": async (from) => balanceEnvelope(some(await readPesoBalance(from)), "fintual-peso-balance"),
  "listed trades": async (from) => listedTradesEnvelope(some(await readWalletList(from, false, () => undefined))),
  "wallet list": async (from) => {
    const { value, read_at } = some(await readWalletList(from, true, (err) => expect.fail(String(err))));
    if (!("movements" in value.compare)) throw new Error("not comparable");
    return walletListEnvelope(value.compare, read_at);
  },
};

it.each(Object.entries(ENVELOPES))("sends the same %s from the site and from its file", async (_what, envelope) => {
  const live = await envelope({ stored: false, gql: site });
  expect(await envelope({ stored: true, gql: noSite })).toEqual(live);
});

it("sends the same catalog from the walk and from its file", async () => {
  vi.useFakeTimers();
  const walking = readCatalog({ stored: false, gql: site });
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  const live = catalogEnvelope(some(await walking));
  expect(live.payload.assets).toHaveLength(1);
  expect(catalogEnvelope(some(await readCatalog({ stored: true, gql: noSite })))).toEqual(live);
});

it("fails a wallet list whose shares could not be kept, and sends without shares the site did not give", async () => {
  const ignored = vi.fn();
  const failing = (err: Error): FintualGql => (operation, query, variables, opts) => (operation === "NwTrackerStocksPositions" ? Promise.reject(err) : site(operation, query, variables, opts));
  expect((await readWalletList({ stored: false, gql: failing(new Error("HTTP 500")) }, true, ignored))?.value).toMatchObject({ compare: { holdings: null } });
  await expect(readWalletList({ stored: false, gql: failing(new AnswerNotKeptError("x", "disk full")) }, true, ignored)).rejects.toThrow("disk full");
  expect(ignored).toHaveBeenCalledTimes(1);
});

const order = (id: string, over: object) => ({ id, assetOrder: { id: `${id}0`, capital: usd(60), asset: { symbol: "ZZWL" }, fulfilledAt: "2097-10-02T02:30:00Z", shares: 1.123456789, state: "fulfilled", ...over } });
/** The site with other lists, asked for nothing but them when `alone`. */
const listing = (over: object, alone = false): FintualGql => (operation, query, variables, opts) =>
  operation === "NwTrackerWalletMovements" ? Promise.resolve({ ...structuredClone(LISTS), ...over }) : alone ? Promise.reject(new Error("HTTP 500")) : site(operation, query, variables, opts);

it("sends the executed trades of a list with an order open, from the one answer kept of it", async () => {
  const gql = listing({ stocksWalletAssetSubscriptionInstructions: [order("6", {}), order("7", { fulfilledAt: null, shares: null, state: "declared" }), order("8", { fulfilledAt: null, state: "canceled" })] }, true);
  const live = some(await readWalletList({ stored: false, gql }, false, () => undefined));
  expect(live.value.compare).toEqual({ pending: "a buy" });
  expect(listedTradesEnvelope(live).payload.trades).toEqual([{ list_id: "fintual-buy:6", kind: "buy", ticker: "ZZWL", occurred_on: "2097-10-01", amount: 60, currency: "usd", units: "1.123456789" }]);
  expect(listedTradesEnvelope(some(await readWalletList({ stored: true, gql: noSite }, false, () => undefined)))).toEqual(listedTradesEnvelope(live));
});

it("sends the executed trades beside a list the app does not read, or a balance the site did not give", async () => {
  const trades = { stocksWalletAssetRedemptionInstructions: [order("9", {})] };
  for (const gql of [listing({ ...trades, stocksWalletCashMergers: [{ id: "1" }] }), listing(trades, true)]) {
    const read = some(await readWalletList({ stored: false, gql }, false, () => undefined));
    expect(read.value.trades).toHaveLength(1);
    expect(read.value.compare).toEqual({ failed: expect.any(Error) as Error });
  }
});

it("keeps the names of the queries and their variables, not their text nor the page", async () => {
  await readCashInterests({ stored: false, gql: site });
  const dir = path.join(root, "fintual-readings");
  const text = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("");
  expect(text).toContain('"request":"NwTrackerWalletCashInterests","variables":{"limit":50,"offset":50}');
  expect(text).not.toMatch(/https?:|query |cookie|referer/i);
});
