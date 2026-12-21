/**
 * The `X-Live-Inputs` response header (docs/untangle-plan.md F8): which live inputs a GET API
 * response read — `none`, or the tickers whose live quote it read plus one token per live
 * exchange rate it read and `$dimming` (the dashboard's sync dimming), comma-separated. A live rate
 * is named by its pair key (`<BASE>_<QUOTE>`, upper case, as `live_market_quotes` stores it): `$fx`
 * is USD/CLP (the live dollar, the token it has always had), `$fx:EUR_USD` any other pair
 * (2026-11-12). `$mode`: the response read the off-hours setting (a NYSE stock's today price;
 * docs/off-hours-prices-plan.md), and an off-hours price is announced under `<TICKER>@OH`, a
 * ticker token of its own. `$anchor:<market>` (a `markets` id: `nyse`, `santiago`, `london`, …): the response read that market's live day anchor
 * (docs/history/live-day-anchor-plan.md), which rolls at the market's regular open. The server writes it (`server/src/liveInputsHeader.ts`), the client reads it to
 * refetch a query only when one of its inputs moved (`client/src/liveInputs.ts`).
 */

export const LIVE_INPUTS_HEADER = "X-Live-Inputs";

/** The live dollar's pair key. */
export const USD_CLP_PAIR_KEY = "USD_CLP";

const FX_TOKEN = "$fx";
const FX_PAIR_PREFIX = "$fx:";
const DIMMING_TOKEN = "$dimming";
const MODE_TOKEN = "$mode";
const ANCHOR_PREFIX = "$anchor:";
const NONE_TOKEN = "none";

/**
 * A market whose live day anchor rolls at its regular open: an id of the server's `markets` table
 * (lower case letters, digits and `_`), so a new exchange needs no client change.
 */
export type SessionMarket = string;

function isSessionMarket(value: string): boolean {
  return /^[a-z0-9_]+$/.test(value);
}

/** `fx`: the pair keys of the live rates read (`USD_CLP`, `EUR_USD`, …). */
export type LiveInputs = {
  tickers: ReadonlySet<string>;
  fx: ReadonlySet<string>;
  dimming: boolean;
  mode: boolean;
  anchors: ReadonlySet<SessionMarket>;
};

/**
 * What moved since the stamp the client saw (`GET /api/live-quotes/stamp?since=`); `fx`: pair keys.
 * `data`: the database took a logged write (an import, an edit, a sync's rows) — no response names
 * it among its inputs, so every query refetches. `mode`: the off-hours setting switched. `anchors`: the
 * markets whose live day anchor rolled (a regular open; absent from an older server).
 */
export type LiveQuoteMoves = {
  all: boolean;
  tickers: string[];
  fx: string[];
  dimming: boolean;
  data: boolean;
  mode: boolean;
  anchors?: SessionMarket[];
};

function fxToken(pairKey: string): string {
  return pairKey === USD_CLP_PAIR_KEY ? FX_TOKEN : `${FX_PAIR_PREFIX}${pairKey}`;
}

/** USD/CLP first, then the other pairs by key. */
export function sortFxPairKeys(keys: Iterable<string>): string[] {
  return [...new Set(keys)].sort((a, b) =>
    a === USD_CLP_PAIR_KEY ? -1 : b === USD_CLP_PAIR_KEY ? 1 : a < b ? -1 : a > b ? 1 : 0
  );
}

export function formatLiveInputs(inputs: {
  tickers: Iterable<string>;
  fx: Iterable<string>;
  dimming: boolean;
  mode?: boolean;
  anchors?: Iterable<SessionMarket>;
}): string {
  const tokens = [...inputs.tickers].sort();
  tokens.unshift(...sortFxPairKeys(inputs.fx).map(fxToken));
  if (inputs.dimming) tokens.unshift(DIMMING_TOKEN);
  tokens.unshift(...[...new Set(inputs.anchors ?? [])].sort().map((m) => `${ANCHOR_PREFIX}${m}`));
  if (inputs.mode) tokens.unshift(MODE_TOKEN);
  return tokens.length > 0 ? tokens.join(",") : NONE_TOKEN;
}

/** Null when there is no header (the response names nothing: refetch it on every move). */
export function parseLiveInputs(header: string | null): LiveInputs | null {
  if (header == null) return null;
  const tickers = new Set<string>();
  const fx = new Set<string>();
  let dimming = false;
  let mode = false;
  const anchors = new Set<SessionMarket>();
  for (const raw of header.split(",")) {
    const token = raw.trim();
    if (token === "" || token === NONE_TOKEN) continue;
    if (token === FX_TOKEN) fx.add(USD_CLP_PAIR_KEY);
    else if (token.startsWith(FX_PAIR_PREFIX)) fx.add(token.slice(FX_PAIR_PREFIX.length).toUpperCase());
    else if (token === DIMMING_TOKEN) dimming = true;
    else if (token === MODE_TOKEN) mode = true;
    else if (token.startsWith(ANCHOR_PREFIX)) {
      const market = token.slice(ANCHOR_PREFIX.length);
      if (!isSessionMarket(market)) throw new Error(`unknown market in live input ${token}`);
      anchors.add(market);
    }
    else tickers.add(token.toUpperCase());
  }
  return { tickers, fx, dimming, mode, anchors };
}
