/**
 * The cash Fintual states its dollar wallet holds, read from the site's own `/gql/` — the
 * `stocksWallet` field the wallet page asks for (query text from Fintual's web bundle, 2026-12-15:
 * `stocksWallet { id balance { amount currency } updatedAt }`, plus `pendingAssetBuysAmount` from the
 * home summary) — with the session cookie of the other Fintual reads (`FINTUAL_COOKIE`).
 *
 * Sent as `broker.balances`; the server holds it to the Fintual USD ledger. The figures beside the
 * balance ride in `stated` for a person comparing them: which one the ledger follows while a buy is
 * pending is an observation the check's verdicts will show. A changed shape throws, as does a balance
 * in any currency but dollars: a silently missing figure would read as a difference.
 */
import type { BrokerBalance } from "nw-tracker-contracts";
import { fintualGql, fintualSessionCookie } from "./gql.js";

const OPERATION = "NwTrackerStocksWallet";
const QUERY = `query ${OPERATION} { stocksWallet { id balance { amount currency } pendingAssetBuysAmount updatedAt } }`;

const RE_ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

function cents(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Fintual stocksWallet: ${what} ${JSON.stringify(value)} is not a number`);
  return Math.round(value * 100) / 100;
}

/** Decode `stocksWallet` into the dollar wallet's stated balance. */
export function decodeFintualWalletBalance(data: unknown): BrokerBalance {
  const w = (data as { stocksWallet?: unknown } | null)?.stocksWallet;
  if (w == null || typeof w !== "object") throw new Error("Fintual /gql: stocksWallet missing");
  const { balance, pendingAssetBuysAmount, updatedAt } = w as Record<string, unknown>;
  const b = (balance ?? null) as { amount?: unknown; currency?: unknown } | null;
  if (b == null || typeof b !== "object") throw new Error(`Fintual stocksWallet: balance ${JSON.stringify(balance)}`);
  if (typeof b.currency !== "string" || b.currency.toLowerCase() !== "usd") {
    throw new Error(`Fintual stocksWallet: balance currency ${JSON.stringify(b.currency)}, expected USD`);
  }
  let statedAt: string | null = null;
  if (updatedAt != null) {
    if (typeof updatedAt !== "string" || !RE_ISO_INSTANT.test(updatedAt) || Number.isNaN(Date.parse(updatedAt))) {
      throw new Error(`Fintual stocksWallet: updatedAt ${JSON.stringify(updatedAt)} is not an ISO instant`);
    }
    statedAt = new Date(updatedAt).toISOString();
  }
  return {
    currency: "usd",
    cash: cents(b.amount, "balance.amount"),
    stated: { pending_asset_buys: cents(pendingAssetBuysAmount, "pendingAssetBuysAmount") },
    stated_at: statedAt,
  };
}

/** The dollar wallet's balance as Fintual states it now. */
export async function fetchFintualWalletBalance(): Promise<BrokerBalance> {
  const data = await fintualGql(OPERATION, QUERY, {}, {
    cookie: fintualSessionCookie(),
    referer: "https://fintual.cl/f/stocks/wallet/",
  });
  return decodeFintualWalletBalance(data);
}
