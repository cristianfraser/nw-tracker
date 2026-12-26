/** Values the server and the client must agree on outside a payload (docs/untangle-plan.md F8). */

/** The usage log's page-view beacon: a POST the read-only demo accepts. */
export const USAGE_PAGE_VIEW_PATH = "/api/usage/page-view";

/** The hosted demo's click beacon (client `demoInteractionLog.ts`), accepted there like the page view's. */
export const USAGE_INTERACTIONS_PATH = "/api/usage/interactions";

/** The most clicks one click beacon carries. */
export const DEMO_INTERACTIONS_MAX_BATCH = 20;

/**
 * A name in the click log: one written in the client's code (`data-track`, `data-tile`), or a link's
 * address. The endpoint is public and its rows are kept, so nothing that reads like free text fits.
 */
export const DEMO_INTERACTION_NAME = /^[\w:./-]{1,80}$/;

/**
 * The live-quotes poll's default interval (server `LIVE_QUOTES_INTERVAL_MS`); the client refetches
 * the live dashboard queries on the same period, so account marks refresh after each tick.
 */
export const LIVE_QUOTES_DEFAULT_INTERVAL_MS = 5 * 60_000;

/**
 * The ledger's home currency, pesos: checking, the peso cash ledgers and the card's billing frame
 * are kept in it, and a request that names no `unit` is answered in it. Every other currency is
 * foreign cash (server `cashCurrency.ts`).
 */
export const HOME_CURRENCY = "clp";

/** `code` is the home currency (pesos). */
export function isHomeCurrency(code: string): boolean {
  return code === HOME_CURRENCY;
}

/**
 * The account kinds (the leaf kind an account's `category_slug` states) whose page is the checking
 * page: the cartola checking kinds and the cash ledger leaves. The client mounts the page from it
 * before the detail bundle is in; the server's own rule is the account profile
 * (`isCheckingPageAccount`, `checkingStatement.ts`), and a server test holds the two together.
 */
export const CHECKING_PAGE_KIND_SLUGS: readonly string[] = [
  "cuenta_corriente",
  "cuenta_vista",
  "clp",
  "usd",
  "foreign_cash",
  "buda_clp",
];

/** The age /projections retires at (server `projections.ts`). */
export const PROJECTION_RETIRE_AGE = 65;

/**
 * The bounds of every /projections input: the server refuses a request outside them
 * (`projectionParamsFromQuery`) and the form sends only values inside them, so both read this.
 */
export const PROJECTION_NUMBER_PARAM_BOUNDS = {
  real_return_pct: [-5, 20],
  retire_return_pct: [-5, 20],
  end_age: [PROJECTION_RETIRE_AGE + 1, 110],
  swr_pct: [0, 25],
  pct_balance_pct: [0, 25],
  liquidate_other_pct: [0, 100],
} as const satisfies Record<string, readonly [number, number]>;

/** Bounds of the money inputs (monthly contribution, fixed income, passive rent), in the currency typed. */
export const PROJECTION_MONEY_BOUNDS: readonly [number, number] = [0, 1_000_000_000];

/** Bounds of every `inflation_<code>_pct` input. */
export const PROJECTION_INFLATION_BOUNDS: readonly [number, number] = [0, 30];

/**
 * The API's breaking-change version. Bump it in the commit that changes an endpoint in a way a
 * client built before it cannot use (a renamed or removed route, field or query parameter, a
 * request body it would now refuse or misread). The client sends the version it was built with
 * on every request ({@link API_VERSION_HEADER}); a server on another version refuses the request
 * with 409 `{ error: CLIENT_OUTDATED_ERROR, api_version }` before any route runs, and the tab
 * reloads onto the served client at once (server `apiVersion.ts`, client `clientBuild.ts`).
 * A change an older client still reads (an added field, a new route) needs no bump: the tab picks
 * up the new client at its next navigation.
 */
export const API_VERSION = 22;

/** The request header carrying the client's {@link API_VERSION}. */
export const API_VERSION_HEADER = "x-nw-api-version";

/** The `error` of the 409 a server answers a client built for another {@link API_VERSION}. */
export const CLIENT_OUTDATED_ERROR = "client_outdated";

/**
 * The most top-level lines a home-strip card's breakdown draws (a block: a sub-group's head line
 * with its nested lines, or one account line). A card with more blocks shows the heaviest
 * `STRIP_BREAKDOWN_MAX_LINES − 1` and one closing «+N more» line (`breakdown_cap`).
 */
export const STRIP_BREAKDOWN_MAX_LINES = 6;

/**
 * How a loan's cuota is set. `variable`: the person pays what they choose above a minimum, and the app
 * computes that minimum, the payoff projection and the extra capital. `fixed`: they pay the agreed cuota.
 * Not the rate's kind: a fixed or a mixed rate can have either.
 */
export const LOAN_PAYMENT_TYPES = ["variable", "fixed"] as const;
export type LoanPaymentType = (typeof LOAN_PAYMENT_TYPES)[number];

/** Whether the amount a lender charges on beyond its stated balance is debt too, or only what its interest is worked out on. */
export const OUTSIDE_BALANCE_ANSWERS = ["owed", "not_owed"] as const;
export type OutsideBalanceAnswer = (typeof OUTSIDE_BALANCE_ANSWERS)[number];
