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

const PESO_OPERATION = "NwTrackerCashBalance";
/**
 * The peso balance: the root field `trxClCashBalance { amountClp error }` Fintual's web app asks for
 * beside `stocksWallet` (query text from its bundle; read on the home server 2026-12-16: type
 * `TrxClCashBalance`, `amountClp` a string, «"0"» that day, `error` null). Asked in its own query, so a
 * failing peso read leaves the dollar read standing. A stated `error`, a missing field or an amount that
 * is not whole pesos throws — never a guessed figure.
 */
const PESO_QUERY = `query ${PESO_OPERATION} { trxClCashBalance { amountClp error } }`;

/**
 * Whole digits, or one or two decimals («125000», «125000.0»). Three decimals are refused: «125.000»
 * would be 125 as a decimal and 125.000 in a Chilean rendering, and the read must not choose.
 */
const RE_DECIMAL = /^-?\d+(?:\.\d{1,2})?$/;

/** Decode `trxClCashBalance` into Fintual's stated peso balance: whole pesos. */
export function decodeFintualPesoBalance(data: unknown): BrokerBalance {
  const b = (data as { trxClCashBalance?: unknown } | null)?.trxClCashBalance;
  if (b == null || typeof b !== "object" || Array.isArray(b)) {
    throw new Error(`Fintual /gql: trxClCashBalance ${JSON.stringify(b)} is not { amountClp, error }`);
  }
  const keys = Object.keys(b).sort().join(",");
  if (keys !== "amountClp,error") throw new Error(`Fintual trxClCashBalance has fields ${keys}, expected amountClp,error`);
  const { amountClp, error } = b as { amountClp: unknown; error: unknown };
  if (error != null) throw new Error(`Fintual trxClCashBalance states an error: ${JSON.stringify(error)}`);
  if (typeof amountClp !== "string" || !RE_DECIMAL.test(amountClp)) {
    throw new Error(`Fintual trxClCashBalance.amountClp ${JSON.stringify(amountClp)} is not plain digits (at most two decimals)`);
  }
  const cash = Number(amountClp);
  if (!Number.isSafeInteger(cash)) throw new Error(`Fintual trxClCashBalance.amountClp ${JSON.stringify(amountClp)} is not whole pesos`);
  return { currency: "clp", cash: cash === 0 ? 0 : cash, stated: {}, stated_at: null };
}

/** Fintual's peso balance as it states it now. */
export async function fetchFintualPesoBalance(): Promise<BrokerBalance> {
  const data = await fintualGql(PESO_OPERATION, PESO_QUERY, {}, {
    cookie: fintualSessionCookie(),
    referer: "https://fintual.cl/f/stocks/wallet/",
  });
  return decodeFintualPesoBalance(data);
}
