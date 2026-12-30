import {
  API_VERSION,
  API_VERSION_HEADER,
  CLIENT_OUTDATED_ERROR,
  isHomeCurrency,
} from "nw-tracker-contracts/dto/apiConstants";
import { applyWorstCase, breakUiMode } from "./breakUiWorstCase";
import type { StatementAcceptance } from "nw-tracker-contracts/requests/creditCard";
import type * as FlowsReq from "nw-tracker-contracts/requests/flows";
import type * as AccountsReq from "nw-tracker-contracts/requests/accounts";
import type * as GroceriesReq from "nw-tracker-contracts/requests/groceries";
import type { SetShipmentDateInput, SetShipmentTrackingInput } from "nw-tracker-contracts/requests/shipments";
import type * as MovementsReq from "nw-tracker-contracts/requests/movements";
import type { ApvDepositsResponse } from "nw-tracker-contracts/dto/stateBonus";
import type { SavingsRowsResponse } from "nw-tracker-contracts/dto/savingsRows";
import type * as MortgageReq from "nw-tracker-contracts/requests/mortgage";
import type * as CreditCardReq from "nw-tracker-contracts/requests/creditCard";
import type * as SyncReq from "nw-tracker-contracts/requests/sync";
import type * as ConditionReq from "nw-tracker-contracts/requests/conditionFindings";
import type { BrokerFundNameAnswerInput } from "nw-tracker-contracts/requests/brokerFundNames";
import type { CardAccountsJoin } from "nw-tracker-contracts/requests/creditCard";
import type { OffHoursPricesSetting } from "nw-tracker-contracts/requests/settings";
import type { DashboardClocksPut } from "nw-tracker-contracts/requests/dashboardClocks";
import type { ChartReferenceLinesResponse } from "nw-tracker-contracts/dto/referenceLines";
import type { ChartReferenceLineCreate } from "nw-tracker-contracts/requests/referenceLines";
import type { PayslipConfirm, PayslipPageAnswer, PayslipRefusal, PayslipsWaitingResponse } from "nw-tracker-contracts/payslipUpload";
import type { IncomeRegimeBody, IncomeRegimeSimulateBody } from "nw-tracker-contracts/requests/incomeRegimes";
import type {
  IncomeRegimeSimulateResponse,
  IncomeRegimesResponse,
  IncomeRegimeViewDto,
  ShipmentCarriersDto,
} from "nw-tracker-contracts/dto";
import { reloadForOutdatedApiVersion, reloadStaleTabAfterFailedRead } from "./clientBuild";
import { apiBase } from "./apiBase";
import { playUiSound, uiSoundWriting, uiSoundWritten } from "./uiSounds";
import i18n from "./i18n";
import { formatInstrumentUnits, formatMoney } from "./format";
import type { CashOpeningBalanceDto, PositionOpeningHoldingDto } from "nw-tracker-contracts/dto/accounts";
import type { CardClosingDto } from "nw-tracker-contracts/dto/creditCard";
import type { DisplayUnit } from "./queries/keys";
import type { RefundLineRef } from "./refundLinkDraft";
import { attachLiveInputs, LIVE_INPUTS_HEADER, parseLiveInputs, type LiveQuoteMoves } from "./liveInputs";

const base = apiBase;

/**
 * A server-built `/api/…` link (an `<a href>`, a URL pdf.js reads) resolved against the same API
 * base every request uses, so it reaches the server in dev (Vite proxy) and production alike.
 */
export function apiHref(path: string): string {
  return `${base()}${path}`;
}

/**
 * What a user sees when the API answers with a page instead of JSON or does not answer at all.
 * The developer instruction (start the API) is appended in dev builds only. Translated at call
 * time — never cache the result.
 */
function apiTroubleMessage(key: "common.apiUnreachable" | "common.apiBadResponse", detail: string): string {
  const message = i18n.t(key);
  return import.meta.env.DEV
    ? `${message} Start the API in another terminal: cd server && npm run dev (port 3001). (${detail})`
    : message;
}

/**
 * The hosted demo serves reads plus a few counted edits (server: `demoReadOnlyMiddleware`,
 * `demoWriteQuotaMiddleware`). Turn its sentinels — 403 `demo_read_only` for a closed edit, 429
 * `demo_write_limit` once a visitor's daily edits are spent — into a sentence instead of letting
 * the raw JSON body surface as the error. Translated at call time — never cache the result (the
 * language can change at runtime).
 */
function demoReadOnlyMessage(status: number, body: string): string | null {
  if (status === 403 && body.includes("demo_read_only")) return i18n.t("demo.readOnly");
  if (status === 429 && body.includes("demo_write_limit")) return i18n.t("demo.writable.limitReached");
  return null;
}

const PAYSLIP_REFUSAL_KEYS: Record<PayslipRefusal["error"] | "ingest_unavailable", string> = {
  not_a_pdf: "payslipIntake.refusals.not_a_pdf",
  not_a_payslip: "payslipIntake.refusals.not_a_payslip",
  another_person: "payslipIntake.refusals.another_person",
  draft_gone: "payslipIntake.refusals.draft_gone",
  ingest_unavailable: "common.ingestUnavailable",
};

/**
 * A route error with a `code` the client words itself (its fields fill the copy); null for any
 * other. Translated at call time.
 */
function codedErrorMessage(body: Record<string, unknown>): string | null {
  // A hand movement that changes a balance a cartola on file states (server: `checkingLedgerWriteGuard.ts`).
  if (body.code === "checking_ledger_contradicted" && typeof body.month === "string") {
    return i18n.t("accountDetail.checking.ledgerContradicted", { month: body.month });
  }
  // A payslip not taken in, and any document while the service that reads them is down (server: `payslipUpload.ts`, `ingestFeeder.ts`).
  if (typeof body.reason === "string" && body.reason in PAYSLIP_REFUSAL_KEYS) return i18n.t(PAYSLIP_REFUSAL_KEYS[body.reason as PayslipRefusal["error"]]);
  // A held stock whose instrument has no ISIN on file (server: `usEstateExposure.ts`).
  if (body.code === "isin_missing" && Array.isArray(body.tickers)) {
    return i18n.t("taxReturn.estate.isinMissing", { tickers: body.tickers.join(", ") });
  }
  // A held stock with a US ISIN whose issuer the SEC facts do not cover (server: `usEstateExposure.ts`).
  if (body.code === "sec_facts_missing" && Array.isArray(body.tickers)) {
    return i18n.t("taxReturn.estate.secFactsMissing", { tickers: body.tickers.join(", ") });
  }
  // Foreign currency used that a broker held before its first document (server: `taxLots.ts`, `cashOpeningBalances.ts`).
  if (body.code === "cost_basis_unknown" && typeof body.account === "string" && typeof body.date === "string" && typeof body.units === "number" && typeof body.currency === "string") {
    return i18n.t(body.waits === true ? "common.cashCostWaits" : "common.cashCostUnknown", { account: body.account, date: body.date, amount: formatMoney({ value: body.units, currency: body.currency }) });
  }
  // A sale of shares whose purchase is not on file (server: `taxLots.ts`, `positionOpeningHoldings.ts`).
  if (body.code === "cost_basis_unknown" && typeof body.account === "string" && typeof body.date === "string" && typeof body.units === "number") {
    if (body.coins === true) return i18n.t("common.coinCostUnknown", { account: body.account, date: body.date, units: formatInstrumentUnits(body.units, "coin") });
    return i18n.t("common.costBasisUnknown", { account: body.account, date: body.date, units: formatInstrumentUnits(body.units, "shares") });
  }
  // A refund filed outside spending («no cuenta»), which links to no purchase (server: `cardRefundLinkWrites.ts`).
  if (body.code === "refund_not_spending") return i18n.t("expenses.creditCard.lineRow.refund.notSpending");
  const missing = missingDataOf(body);
  return missing && i18n.t(missing.key, missing.params);
}

const NO_DATA_REASONS = ["ledger", "dollar_rate", "net_worth"] as const;

/** What the install does not have yet, as the copy that says so: a page shows it as its empty state (`NoDataYet`). */
export type MissingData = {
  key: `common.noDataYet.${(typeof NO_DATA_REASONS)[number]}` | `common.seriesNotSynced.${(typeof UNSYNCED_SERIES)[number]}` | "common.unitWithoutRates";
  params?: { unit: string };
};

function missingDataOf(body: Record<string, unknown>): MissingData | null {
  // A rate series the install has not synced yet (server: `seriesNotSynced.ts`).
  if (body.code === "series_not_synced" && typeof body.series === "string" && isUnsyncedSeries(body.series)) {
    return { key: `common.seriesNotSynced.${body.series}` };
  }
  // A page with nothing to work from yet (server: `noDataYet.ts`).
  const reason = NO_DATA_REASONS.find((r) => r === body.reason);
  if (body.code === "no_data_yet" && reason !== undefined) return { key: `common.noDataYet.${reason}` };
  // A display currency the install holds no rates of (server: `displayUnits.ts`).
  if (body.code === "unit_without_rates" && typeof body.unit === "string") {
    return { key: "common.unitWithoutRates", params: { unit: body.unit.toUpperCase() } };
  }
  return null;
}

const UNSYNCED_SERIES = ["uf", "utm", "ipc_official", "observado_usd", "observado_eur"] as const;
const isUnsyncedSeries = (s: string): s is (typeof UNSYNCED_SERIES)[number] => (UNSYNCED_SERIES as readonly string[]).includes(s);

/**
 * Route errors reach the client as `{ "error": "<message>" }` (server terminal error
 * middleware and most explicit 4xx answers). Surface the message itself, not the JSON text;
 * any other body shape is shown as-is.
 */
export function apiErrorMessage(body: string): string {
  try {
    // json-ok: every field read is typeof-checked below; not JSON is the answer (the body is the message)
    const parsed: unknown = JSON.parse(body);
    if (parsed != null && typeof parsed === "object") {
      const coded = codedErrorMessage(parsed as Record<string, unknown>);
      if (coded) return coded;
      const error = (parsed as { error?: unknown }).error;
      if (typeof error === "string" && error.trim() !== "") return error;
    }
  } catch {
    /* not JSON: the body is the message */
  }
  return body;
}

function isProbablyHtml(body: string) {
  const t = body.trimStart();
  return t.startsWith("<!") || t.startsWith("<html") || t.startsWith("<");
}

/** The API version a `client_outdated` refusal names (server `apiVersion.ts`), or null when it names none. */
function clientOutdatedServedVersion(status: number, body: string): number | null | undefined {
  if (status !== 409) return undefined;
  let parsed: unknown;
  try {
    // json-ok: not JSON is the answer (undefined); error and api_version are checked below
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (parsed == null || typeof parsed !== "object") return undefined;
  const { error, api_version } = parsed as { error?: unknown; api_version?: unknown };
  if (error !== CLIENT_OUTDATED_ERROR) return undefined;
  return typeof api_version === "number" ? api_version : null;
}

/** A request the server refused: its message, and the HTTP status for a caller that acts on one. */
export class ApiStatusError extends Error {
  readonly status: number;
  /** What the install does not have yet, when that is the failure; null for any other. */
  readonly missing: MissingData | null;
  constructor(message: string, status: number, missing: MissingData | null = null) {
    super(message);
    this.status = status;
    this.missing = missing;
  }
}

/** What a refusal says the install does not have yet: a 409 with one of those codes, else null. */
export function missingDataOfAnswer(status: number, body: string): MissingData | null {
  if (status !== 409) return null;
  try {
    // json-ok: every field read is checked in `missingDataOf`; not JSON is the answer (none of those codes)
    const parsed: unknown = JSON.parse(body);
    return parsed != null && typeof parsed === "object" ? missingDataOf(parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * `computeOnly`: a POST that only works something out (a preview, a dry run). Its failure is no
 * failed write, so it makes no sound.
 */
type ApiRequestInit = RequestInit & { computeOnly?: boolean };

/** A failed request is heard when it asked to change something. */
export function failedWriteSounds({ method, computeOnly }: ApiRequestInit): boolean {
  return (method ?? "GET").toUpperCase() !== "GET" && !computeOnly;
}


/**
 * The one request path: fetch, then one error rule for every route — the demo's read-only answer
 * as a sentence, an HTML page as a "server unreachable" sentence, a JSON `{ error }` as its message.
 * Every request names the API version this client was built for; a server on another one refuses
 * it as `client_outdated` and the tab reloads onto the served client, and a read that fails while
 * the tab already knows it runs an older build reloads it too once the server answers its health probe (clientBuild.ts).
 */
async function request(path: string, { computeOnly, ...init }: ApiRequestInit): Promise<{ res: Response; text: string }> {
  // Every write here answers a button or a field: what the app sends by itself goes around `request`.
  const writing = failedWriteSounds({ ...init, computeOnly }) ? uiSoundWriting() : null;
  const failed = () => {
    if (failedWriteSounds({ ...init, computeOnly })) playUiSound("error");
  };
  const url = `${base()}${path}`;
  const headers = new Headers(init.headers);
  headers.set(API_VERSION_HEADER, String(API_VERSION));
  let res: Response;
  try {
    res = await fetch(url, { credentials: "same-origin", ...init, headers });
  } catch (e) {
    failed();
    if ((init.method ?? "GET").toUpperCase() === "GET") reloadStaleTabAfterFailedRead();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(apiTroubleMessage("common.apiUnreachable", msg), { cause: e });
  }
  const text = await res.text();
  if (!res.ok) {
    failed();
    const trimmed = text.trim();
    const outdated = clientOutdatedServedVersion(res.status, trimmed);
    if (outdated !== undefined) {
      reloadForOutdatedApiVersion(outdated);
      throw new Error(i18n.t("common.clientOutdated"));
    }
    if ((init.method ?? "GET").toUpperCase() === "GET") reloadStaleTabAfterFailedRead();
    const readOnly = demoReadOnlyMessage(res.status, trimmed);
    if (readOnly) throw new Error(readOnly);
    if (isProbablyHtml(text)) throw new Error(apiTroubleMessage("common.apiBadResponse", `HTTP ${res.status}`));
    throw new ApiStatusError(trimmed ? apiErrorMessage(trimmed) : res.statusText, res.status, missingDataOfAnswer(res.status, trimmed));
  }
  if (writing !== null) uiSoundWritten(writing, init.method?.toUpperCase() === "DELETE" ? "delete" : "success");
  return { res, text };
}

async function jForm<T>(path: string, form: FormData, method = "POST"): Promise<T> {
  const { text } = await request(path, { method, body: form });
  const trimmed = text.trim();
  if (trimmed === "") return undefined as T;
  // json-ok: our own server's body, typed by the shared DTOs (a breaking change bumps API_VERSION)
  return JSON.parse(trimmed) as T;
}

async function j<T>(path: string, init?: ApiRequestInit): Promise<T> {
  const { res, text } = await request(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const trimmed = text.trim();
  if (res.status === 204 || trimmed === "") {
    return undefined as T;
  }

  const ct = res.headers.get("content-type") ?? "";
  if (isProbablyHtml(text) || (ct.includes("text/html") && !ct.includes("json"))) {
    throw new Error(apiTroubleMessage("common.apiBadResponse", `content-type ${ct || "none"}`));
  }

  let parsed: T;
  try {
    // json-ok: our own server's body, typed by the shared DTOs (a breaking change bumps API_VERSION)
    parsed = JSON.parse(text) as T;
  } catch {
    throw new Error(
      apiTroubleMessage(
        "common.apiBadResponse",
        `not JSON, starts with: ${trimmed.slice(0, 60).replace(/\s+/g, " ")}…`
      )
    );
  }
  if (breakUiMode() === "worst") parsed = applyWorstCase(parsed);
  return attachLiveInputs(parsed, parseLiveInputs(res.headers.get(LIVE_INPUTS_HEADER)));
}

/** The query both spent endpoints share (`range` only the page's). */
function refundLineParams({ source, account_id, line_id }: RefundLineRef) {
  return { source, account_id: String(account_id), line_id: String(line_id) };
}

function expensesSpentQuery(p: import("./types").ExpensesSpentParams): URLSearchParams {
  const q = new URLSearchParams({ unit: p.unit, mode: p.mode, level: p.level, range: p.range });
  if (p.includePreTax) q.set("include_pre_tax", "1");
  if (p.excludedBigGroups.length > 0) q.set("exclude_big_groups", [...p.excludedBigGroups].sort().join(","));
  return q;
}

/** A typed prepayment: one that waits, by its id, or one in the ledger, by its movement. */
export type LoanPrepaymentRef = { waiting: number } | { recorded: number };
const loanPrepaymentPath = (at: LoanPrepaymentRef): string => ("waiting" in at ? `loan-prepayments/${at.waiting}` : `loan-ledger-prepayments/${at.recorded}`);

/** `GET|PUT /api/settings/off-hours-prices`: the switch, and whether this deployment offers it (not the demo). */
export type OffHoursPricesSettingResponse = { enabled: boolean; available: boolean };

export const api = {
  sidebarNav: () => j<import("./types").SidebarNavResponse>("/api/meta/sidebar-nav"),
  panelNetWorthTree: () =>
    j<{ net_worth: import("./types").NavTreeNodeDto | null }>("/api/meta/panel-net-worth-tree"),
  accountsAll: () => j<{ accounts: import("./types").AccountListRow[] }>("/api/accounts"),
  createAccount: (body: import("./panelAccounts/panelAccountFormTypes").PanelAccountCreateBody) =>
    j<{
      account_id: number;
      asset_group_id: number;
      created_leaf_bucket: boolean;
      ticker: string | null;
    }>("/api/accounts", { method: "POST", body: JSON.stringify(body) }),
  deleteAccount: (id: number) => j<{ ok: boolean; deleted: number }>(`/api/accounts/${id}`, { method: "DELETE" }),
  updateAccount: (id: number, body: AccountsReq.PanelAccountUpdate) =>
    j<{
      account_id: number;
      name: string;
      asset_group_id: number;
      bucket_slug: string;
      created_leaf_bucket: boolean;
    }>(`/api/accounts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  updateAccountColor: (id: number, color_rgb: string | null) =>
    j<{ color_rgb: string | null; color: string }>(`/api/accounts/${id}/color`, {
      method: "PATCH",
      body: JSON.stringify({ color_rgb }),
    }),
  updateAccountExcludeFromGroupTotals: (id: number, exclude_from_group_totals: boolean) =>
    j<{ exclude_from_group_totals: 0 | 1 }>(`/api/accounts/${id}/exclude-from-group-totals`, {
      method: "PATCH",
      body: JSON.stringify({ exclude_from_group_totals }),
    }),
  updatePortfolioGroupColor: (slug: string, color_rgb: string | null) =>
    j<{ color_rgb: string | null; color: string }>(`/api/portfolio-groups/${slug}/color`, {
      method: "PATCH",
      body: JSON.stringify({ color_rgb }),
    }),
  updatePortfolioGroupBasket: (slug: string, basket: boolean) =>
    j<{ basket: boolean }>(`/api/portfolio-groups/${encodeURIComponent(slug)}/basket`, {
      method: "PATCH",
      body: JSON.stringify({ basket }),
    }),
  updateLiabilityGroupColor: (slug: string, color_rgb: string | null) =>
    j<{ color_rgb: string | null; color: string }>(`/api/liability-groups/${slug}/color`, {
      method: "PATCH",
      body: JSON.stringify({ color_rgb }),
    }),
  recolorPreview: (body: AccountsReq.RecolorDefaults) =>
    j<import("./types").RecolorPreviewResponse>("/api/colors/recolor-preview", { method: "POST", body: JSON.stringify(body) }),
  recolorDefaults: (body: AccountsReq.RecolorDefaults) =>
    j<import("./types").RecolorResponse>("/api/colors/recolor", { method: "POST", body: JSON.stringify(body) }),
  currencies: () => j<import("./types").CurrenciesResponse>("/api/currencies"),
  offHoursPricesSetting: () => j<OffHoursPricesSettingResponse>("/api/settings/off-hours-prices"),
  putOffHoursPricesSetting: (body: OffHoursPricesSetting) =>
    j<OffHoursPricesSettingResponse>("/api/settings/off-hours-prices", { method: "PUT", body: JSON.stringify(body) }),
  dashboardNavSnapshot: (unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").DashboardNavSnapshotResponse>(
      `/api/dashboard/nav-snapshot${qs ? `?${qs}` : ""}`
    );
  },
  /** `root`: the page's nav node slug; the payload covers that page's strip only. */
  dashboardNavContext: (unit: DisplayUnit, root: string) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    q.set("root", root);
    return j<import("./types").DashboardNavContextResponse>(`/api/dashboard/nav-context?${q}`);
  },
  dashboardPageBundle: (unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").DashboardPageBundleResponse>(`/api/dashboard/page-bundle${qs ? `?${qs}` : ""}`);
  },
  /** The home net-worth chart's reference lines: the app's milestones and the added ones. */
  chartReferenceLines: () => j<ChartReferenceLinesResponse>("/api/dashboard/reference-lines"),
  createChartReferenceLine: (body: ChartReferenceLineCreate) =>
    j<ChartReferenceLinesResponse>("/api/dashboard/reference-lines", { method: "POST", body: JSON.stringify(body) }),
  deleteChartReferenceLine: (id: number) =>
    j<{ ok: boolean }>(`/api/dashboard/reference-lines/${id}`, { method: "DELETE" }),
  /** The person's world clocks with each market's session now (`GET /api/dashboard/clocks`). */
  dashboardClocks: () => j<import("./types").DashboardClocksPayload>("/api/dashboard/clocks"),
  /** Stores the whole ordered list; answers the GET payload. */
  putDashboardClocks: (body: DashboardClocksPut) =>
    j<import("./types").DashboardClocksPayload>("/api/dashboard/clocks", { method: "PUT", body: JSON.stringify(body) }),
  /** The markets a clock may follow (`GET /api/markets`). */
  markets: () => j<import("./types").MarketsPayload>("/api/markets"),
  /** The net-worth hero's sparkline: the last `days` days of net worth in the unit. */
  dashboardHeroSeries: (unit: DisplayUnit, days: number) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    q.set("days", String(days));
    return j<import("./types").HeroSeriesPayload>(`/api/dashboard/hero-series?${q.toString()}`);
  },
  dashboardOverviewDaily: (unit: DisplayUnit, days: number) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    q.set("days", String(days));
    return j<import("./types").DashboardOverviewDailyResponse>(
      `/api/dashboard/overview-daily?${q.toString()}`
    );
  },
  dailySeries: (
    unit: DisplayUnit,
    scope: { portfolioGroup?: string; accountId?: number },
    days: number,
    opts?: { perfLevels?: boolean }
  ) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    if (scope.portfolioGroup) q.set("portfolio_group", scope.portfolioGroup);
    if (scope.accountId != null) q.set("account_id", String(scope.accountId));
    q.set("days", String(days));
    if (opts?.perfLevels) q.set("perf_levels", "1");
    return j<import("./types").DailySeriesResponse>(`/api/daily-series?${q.toString()}`);
  },
  valuationTimeseries: (
    unit: DisplayUnit,
    opts?: { portfolio_group?: string }
  ) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    if (opts?.portfolio_group) q.set("portfolio_group", opts.portfolio_group);
    const qs = q.toString();
    return j<import("./types").ValuationTimeseriesResponse>(
      `/api/dashboard/valuation-timeseries${qs ? `?${qs}` : ""}`
    );
  },
  accountsByPortfolioGroup: (portfolioGroup: string, unit: DisplayUnit = "clp") => {
    const q = new URLSearchParams();
    q.set("portfolio_group", portfolioGroup);
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<{ accounts: import("./types").AccountListRow[] }>(`/api/accounts?${qs}`);
  },
  /** A Pasivos group's merged card ledger (`creditCardGroupLedger.ts`), every figure in `unit`. */
  portfolioGroupCcLedger: (slug: string, unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").PortfolioGroupCcLedgerResponse>(
      `/api/portfolio-groups/${encodeURIComponent(slug)}/cc-ledger${qs ? `?${qs}` : ""}`
    );
  },
  /** The credit-card group page's lanes (`ccGroupLanes.ts`): each lane in its card's currency, the sums in `unit`. */
  portfolioGroupCcLanes: (slug: string, unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").CcGroupLanesResponse>(
      `/api/portfolio-groups/${encodeURIComponent(slug)}/cc-lanes${qs ? `?${qs}` : ""}`
    );
  },
  /** The mortgage group page (`mortgageGroupGlance.ts`), every sum in `unit`. */
  mortgageGroupGlance: (slug: string, unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").MortgageGroupGlanceDto>(
      `/api/portfolio-groups/${encodeURIComponent(slug)}/mortgage-glance${qs ? `?${qs}` : ""}`
    );
  },
  /** The real-estate group page (`realEstateGroupGlance.ts`): the properties' page blocks, in `unit`. */
  realEstateGroupGlance: (slug: string, unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").RealEstateGroupGlanceDto>(
      `/api/portfolio-groups/${encodeURIComponent(slug)}/real-estate-glance${qs ? `?${qs}` : ""}`
    );
  },
  /** The Liabilities page (`liabilitiesGlance.ts`): its head and upcoming payments, in `unit`. */
  liabilitiesGlance: (slug: string, unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").LiabilitiesGlanceDto>(
      `/api/portfolio-groups/${encodeURIComponent(slug)}/liabilities-glance${qs ? `?${qs}` : ""}`
    );
  },
  creditCardConfig: (id: string | number) =>
    j<{ config: import("./types").CreditCardAccountConfigDto }>(
      `/api/accounts/${id}/credit-card-config`
    ),
  patchCreditCardConfig: (
    id: string | number,
    body: import("./types").CreditCardConfigPatchBody
  ) =>
    j<{ config: import("./types").CreditCardAccountConfigDto }>(
      `/api/accounts/${id}/credit-card-config`,
      { method: "PATCH", body: JSON.stringify(body) }
    ),
  deleteCcPurchase: (id: string | number, purchaseId: number) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/cc-purchases/${purchaseId}`, { method: "DELETE" }),
  updateCcPurchaseCuotas: (id: number, purchaseId: number, cuotas_totales: number) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/cc-purchases/${purchaseId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cuotas_totales }),
    }),
  /** The day a card whose statements stopped was closed, by hand; null takes it back (server `cards/cardClosedByHand.ts`). */
  putCardClosed: (id: number, body: CreditCardReq.CardClosedPut) =>
    j<{ card_closing: CardClosingDto | null }>(`/api/accounts/${id}/card-closed`, { method: "PUT", body: JSON.stringify(body) }),
  /** The card's statements no check verified, and the owner's acceptance of one (server `cards/statementAcceptance.ts`). */
  cardUnverifiedStatements: (id: number) => j<import("./types").CardUnverifiedStatementsResponse>(`/api/accounts/${id}/cc-unverified-statements`),
  acceptStatement: (id: number, statementId: number, body: StatementAcceptance) =>
    j<import("./types").CardUnverifiedStatementsResponse>(`/api/accounts/${id}/cc-statements/${statementId}/acceptance`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  withdrawStatementAcceptance: (id: number, statementId: number) =>
    j<import("./types").CardUnverifiedStatementsResponse>(`/api/accounts/${id}/cc-statements/${statementId}/acceptance`, { method: "DELETE" }),
  deleteCcStatementLine: (id: string | number, lineId: number) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/cc-statement-lines/${lineId}`, { method: "DELETE" }),
  annulCcPurchase: (id: string | number, lineId: number, annulledOn: string) =>
    j<{ ok: boolean; annulled_purchase_id: number }>(`/api/accounts/${id}/annulled-purchases`, {
      method: "POST",
      body: JSON.stringify({ line_id: lineId, annulled_on: annulledOn }),
      headers: { "Content-Type": "application/json" },
    }),
  undoCcAnnulledPurchase: (id: string | number, annulId: number) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/annulled-purchases/${annulId}`, { method: "DELETE" }),
  /** A card line's cuota count: a count converts it or changes its plan, null turns it back into one charge. */
  setStatementLineCuotas: (id: string | number, lineId: number, cuotas_totales: number | null) =>
    j<{ ok: boolean; purchase_id: number | null }>(
      `/api/accounts/${id}/cc-statement-lines/${lineId}/cuotas`,
      { method: "PUT", body: JSON.stringify({ cuotas_totales }), headers: { "Content-Type": "application/json" } }
    ),
  accountMonthlyPerformance: (id: string | number, unit: DisplayUnit) => {
    const q = !isHomeCurrency(unit) ? `?unit=${encodeURIComponent(unit)}` : "";
    return j<import("./types").AccountMonthlyPerformanceResponse>(
      `/api/accounts/${id}/performance-monthly${q}`
    );
  },
  putCheckingLedgerAnchor: (
    id: string | number,
    body: { amount_clp: number; occurred_on: string } | { clear: true }
  ) =>
    j<{
      ledger_anchor: import("./types").CheckingLedgerAnchorDto | null;
      cartola_derived_anchor: import("./types").CartolaDerivedAnchorDto | null;
    }>(`/api/accounts/${id}/checking-ledger-anchor`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  /** A checking page's statement page (`server/src/checkingStatement.ts`). */
  checkingStatement: (
    id: string | number,
    opts: { before?: string; kind?: import("./types").CheckingStatementKindFilter; q?: string; hideOwn?: boolean }
  ) => {
    const qu = new URLSearchParams();
    if (opts.before) qu.set("before", opts.before);
    if (opts.kind) qu.set("kind", opts.kind);
    if (opts.q) qu.set("q", opts.q);
    if (opts.hideOwn) qu.set("hide_own", "1");
    const qs = qu.toString();
    return j<import("./types").CheckingStatementResponse>(
      `/api/accounts/${id}/checking-statement${qs ? `?${qs}` : ""}`
    );
  },
  accountImportSpecs: (id: string | number) =>
    j<{
      account_id: number;
      category_slug: string | null;
      supports_cc_web_paste: boolean;
      supports_cc_statement_pdf: boolean;
      supports_checking_recent_xlsx: boolean;
      supports_checking_cartola_xlsx: boolean;
      supports_cuenta_vista_web_paste: boolean;
      supports_deposit_certificate_pdf: boolean;
      supports_pension_certificates_pdf: boolean;
    }>(`/api/accounts/${id}/import-specs`),
  importCcWebPaste: (id: string | number, text: string) =>
    j<Record<string, unknown>>(`/api/accounts/${id}/imports/cc-web-paste`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  importCuentaVistaWebPaste: (id: string | number, text: string) =>
    j<Record<string, unknown>>(`/api/accounts/${id}/imports/cuenta-vista-web-paste`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  importCcStatementPdf: (
    id: string | number,
    files: Record<string, File | undefined>
  ) => {
    const form = new FormData();
    if (files.clp) form.append("clp", files.clp);
    if (files.usd) form.append("usd", files.usd);
    return jForm<Record<string, unknown>>(`/api/accounts/${id}/imports/cc-statement-pdf`, form);
  },
  importCheckingRecentXlsx: (id: string | number, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return jForm<Record<string, unknown>>(
      `/api/accounts/${id}/imports/checking-recent-xlsx`,
      form
    );
  },
  importCheckingCartolaXlsx: (id: string | number, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return jForm<Record<string, unknown>>(
      `/api/accounts/${id}/imports/checking-cartola-xlsx`,
      form
    );
  },
  importDepositCertificatePdf: (id: string | number, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return jForm<import("nw-tracker-contracts/depositCertificateUpload").DepositCertificateUploadAnswer>(
      `/api/accounts/${id}/imports/deposit-certificate-pdf`,
      form
    );
  },
  /** `id` null: where accounts are added, for an AFP with no account yet. */
  importPensionCertificatesPdf: (id: string | number | null, files: { contributions?: File; movements?: File }) => {
    const form = new FormData();
    if (files.contributions) form.append("contributions", files.contributions);
    if (files.movements) form.append("movements", files.movements);
    return jForm<import("nw-tracker-contracts/pensionCertificateUpload").PensionCertificateUploadAnswer>(
      id === null ? "/api/imports/pension-certificates-pdf" : `/api/accounts/${id}/imports/pension-certificates-pdf`,
      form
    );
  },
  groupConsolidatedTables: (slug: string, unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").GroupConsolidatedTablesResponse>(
      `/api/groups/${encodeURIComponent(slug)}/consolidated-tables${qs ? `?${qs}` : ""}`
    );
  },
  groupPeriodReturns: (slug: string, unit: DisplayUnit) =>
    j<import("./types").GroupPeriodReturnsResponse>(
      `/api/groups/${encodeURIComponent(slug)}/period-returns${!isHomeCurrency(unit) ? `?unit=${encodeURIComponent(unit)}` : ""}`
    ),
  groupConsolidatedMonthly: (
    slug: string,
    unit: DisplayUnit,
    opts: { page?: number; pageSize?: number; period?: "month" | "year"; installmentMode?: "split" | "total" }
  ) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    if (opts.period === "year") q.set("period", "year");
    if (opts.installmentMode) q.set("installment_mode", opts.installmentMode);
    if (opts.page) q.set("page", String(opts.page));
    if (opts.pageSize) q.set("page_size", String(opts.pageSize));
    const qs = q.toString();
    return j<import("./types").GroupConsolidatedMonthlyPageResponse>(
      `/api/groups/${encodeURIComponent(slug)}/consolidated-monthly${qs ? `?${qs}` : ""}`
    );
  },
  accountDetailBundle: (
    id: string | number,
    unit: DisplayUnit,
    opts?: { granularity?: "monthly" | "daily" }
  ) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    if (opts?.granularity === "daily") q.set("granularity", "daily");
    const qs = q.toString();
    return j<import("./types").AccountDetailBundleResponse>(
      `/api/accounts/${id}/detail-bundle${qs ? `?${qs}` : ""}`
    );
  },
  groupFlows: (
    slug: string,
    opts: {
      page?: number;
      pageSize?: number;
      year?: string;
      type?: string;
      account_id?: number;
      bucket?: string;
      q?: string;
      date_from?: string;
      date_to?: string;
      amount_min?: number;
      amount_max?: number;
      amount_exact?: number;
      amount_currency?: string;
      exclude_spending?: boolean;
    }
  ) => {
    const qu = new URLSearchParams();
    if (opts.page) qu.set("page", String(opts.page));
    if (opts.pageSize) qu.set("page_size", String(opts.pageSize));
    if (opts.year) qu.set("year", opts.year);
    if (opts.type) qu.set("type", opts.type);
    if (opts.exclude_spending) qu.set("exclude_spending", "1");
    if (opts.account_id != null) qu.set("account_id", String(opts.account_id));
    if (opts.bucket) qu.set("bucket", opts.bucket);
    if (opts.q) qu.set("q", opts.q);
    for (const key of ["date_from", "date_to"] as const) {
      if (opts[key]) qu.set(key, opts[key]!);
    }
    for (const key of ["amount_min", "amount_max", "amount_exact"] as const) {
      if (opts[key] != null) qu.set(key, String(opts[key]));
    }
    if (opts.amount_currency) qu.set("amount_currency", opts.amount_currency);
    const qs = qu.toString();
    return j<import("./types").FlowsPageResponse>(
      `/api/groups/${encodeURIComponent(slug)}/flows${qs ? `?${qs}` : ""}`
    );
  },
  accountFlows: (
    id: string | number,
    opts: {
      page?: number;
      pageSize?: number;
      year?: string;
      type?: string;
      q?: string;
      personal_only?: boolean;
      date_from?: string;
      date_to?: string;
      amount_min?: number;
      amount_max?: number;
      amount_exact?: number;
      amount_currency?: string;
    }
  ) => {
    const qu = new URLSearchParams();
    if (opts.page) qu.set("page", String(opts.page));
    if (opts.pageSize) qu.set("page_size", String(opts.pageSize));
    if (opts.year) qu.set("year", opts.year);
    if (opts.type) qu.set("type", opts.type);
    if (opts.q) qu.set("q", opts.q);
    if (opts.personal_only) qu.set("personal_only", "1");
    for (const key of ["date_from", "date_to"] as const) {
      if (opts[key]) qu.set(key, opts[key]!);
    }
    for (const key of ["amount_min", "amount_max", "amount_exact"] as const) {
      if (opts[key] != null) qu.set(key, String(opts[key]));
    }
    if (opts.amount_currency) qu.set("amount_currency", opts.amount_currency);
    const qs = qu.toString();
    return j<import("./types").FlowsPageResponse>(
      `/api/accounts/${id}/flows${qs ? `?${qs}` : ""}`
    );
  },
  groupMonthlyPerformance: (slug: string, unit: DisplayUnit) => {
    const q = new URLSearchParams();
    if (!isHomeCurrency(unit)) q.set("unit", unit);
    const qs = q.toString();
    return j<import("./types").GroupMonthlyPerformanceResponse>(
      `/api/groups/${encodeURIComponent(slug)}/performance-monthly${qs ? `?${qs}` : ""}`
    );
  },
  createAccountMovement: (id: string | number, body: MovementsReq.MovementCreateBody) =>
    j<{ id: number; units_delta: number | null; flow_kind?: string }>(
      `/api/accounts/${id}/movements`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  previewMortgagePayment: (id: string | number, body: import("./types").MortgagePaymentInputDto) =>
    j<import("./types").MortgagePaymentPreviewResponse>(
      `/api/accounts/${id}/mortgage-payments/preview`,
      { method: "POST", body: JSON.stringify(body), computeOnly: true }
    ),
  commitMortgagePayment: (id: string | number, body: import("./types").MortgagePaymentInputDto) =>
    j<import("./types").MortgagePaymentCommitResponse>(`/api/accounts/${id}/mortgage-payments`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** A property, and its mortgage when it has one, entered by hand (`realEstateSetup.ts`). */
  createProperty: (body: MortgageReq.PropertyCreateBody) =>
    j<import("./types").PropertyCreateResponse>("/api/real-estate/properties", { method: "POST", body: JSON.stringify(body) }),
  /** How a loan's cuotas show at the bank and the movements tied to it (`loanCuotaLinks.ts`). */
  loanCuotaLinks: (id: string | number) => j<import("./types").LoanCuotaLinksResponse>(`/api/accounts/${id}/loan-cuota-links`),
  loanCuotaCandidates: (id: string | number, q: string) =>
    j<{ lines: import("./types").LoanCuotaCandidateLine[] }>(
      `/api/accounts/${id}/loan-cuota-candidates?${new URLSearchParams({ q }).toString()}`
    ),
  previewLoanCuotaMatcher: (id: string | number, body: MortgageReq.LoanCuotaMatcherBody) =>
    j<import("./types").LoanCuotaMatcherResult>(`/api/accounts/${id}/loan-cuota-matchers/preview`, {
      method: "POST",
      body: JSON.stringify(body),
      computeOnly: true,
    }),
  declareLoanCuotaMatcher: (id: string | number, body: MortgageReq.LoanCuotaMatcherBody) =>
    j<import("./types").LoanCuotaMatcherResult>(`/api/accounts/${id}/loan-cuota-matchers`, { method: "POST", body: JSON.stringify(body) }),
  removeLoanCuotaMatcher: (id: string | number, matcherId: number) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-cuota-matchers/${matcherId}`, { method: "DELETE" }),
  setLoanCuotaLink: (id: string | number, body: MortgageReq.LoanCuotaLinkBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-cuota-links`, { method: "PUT", body: JSON.stringify(body) }),
  pickLoanCuotaLine: (id: string | number, body: MortgageReq.LoanCuotaPickBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-cuota-picks`, { method: "POST", body: JSON.stringify(body) }),
  answerLoanCapital: (id: string | number, body: MortgageReq.LoanCapitalAnswerBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-capital-answers`, { method: "POST", body: JSON.stringify(body) }),
  settleLoanPrepayment: (id: string | number, body: MortgageReq.LoanPrepaymentSettleBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-prepayment-settlements`, { method: "POST", body: JSON.stringify(body) }),
  unlinkLoanCapital: (id: string | number, body: MortgageReq.LoanCapitalUnlinkBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-capital-unlinks`, { method: "POST", body: JSON.stringify(body) }),
  /** Which fields of the mortgage field set each property and loan has and lacks, and the documents waiting for a loan (`mortgageCompleteness.ts`). */
  mortgageCompleteness: () => j<import("./types").MortgageCompletenessResponse>("/api/real-estate/completeness"),
  setLoanFields: (id: string | number, body: MortgageReq.LoanFieldsBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-fields`, { method: "PUT", body: JSON.stringify(body) }),
  answerLoanCapitalFigure: (id: string | number, body: MortgageReq.LoanCapitalFigureBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-capital-figures`, { method: "POST", body: JSON.stringify(body) }),
  answerLoanLenderCredit: (id: string | number, body: MortgageReq.LoanLenderCreditBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-lender-credits`, { method: "POST", body: JSON.stringify(body) }),
  addLoanPrepayment: (id: string | number, body: MortgageReq.LoanPrepaymentBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/loan-prepayments`, { method: "POST", body: JSON.stringify(body) }),
  correctLoanPrepayment: (id: string | number, at: LoanPrepaymentRef, body: MortgageReq.LoanPrepaymentBody) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/${loanPrepaymentPath(at)}`, { method: "PUT", body: JSON.stringify(body) }),
  dropLoanPrepayment: (id: string | number, at: LoanPrepaymentRef) =>
    j<{ ok: boolean }>(`/api/accounts/${id}/${loanPrepaymentPath(at)}`, { method: "DELETE" }),
  /** The shares a stock position held before its first document, by hand (server `positionOpeningHoldings.ts`). */
  putOpeningHolding: (id: string | number, body: AccountsReq.PositionOpeningHoldingPut) =>
    j<{ opening_holding: PositionOpeningHoldingDto | null }>(`/api/accounts/${id}/opening-holding`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteOpeningHolding: (id: string | number) =>
    j<{ opening_holding: PositionOpeningHoldingDto | null }>(`/api/accounts/${id}/opening-holding`, { method: "DELETE" }),
  /** The balance a broker cash account held before its first document, by hand (server `cashOpeningBalances.ts`). */
  putOpeningBalance: (id: string | number, body: AccountsReq.CashOpeningBalancePut) =>
    j<{ opening_balance: CashOpeningBalanceDto | null }>(`/api/accounts/${id}/opening-balance`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteOpeningBalance: (id: string | number) =>
    j<{ opening_balance: CashOpeningBalanceDto | null }>(`/api/accounts/${id}/opening-balance`, { method: "DELETE" }),
  editMortgageMinimum: (id: string | number, cuota: string, body: MortgageReq.MortgageMinimumEditBody) =>
    j<{ cuota: string; min_loan: number; resplit: boolean; principal_pay: number | null; extra_principal_pay: number | null }>(
      `/api/accounts/${id}/mortgage-payments/${encodeURIComponent(cuota)}/minimum`,
      { method: "PATCH", body: JSON.stringify(body) }
    ),
  savingsRows: (id: string | number) => j<SavingsRowsResponse>(`/api/accounts/${id}/savings-rows`),
  setSavingsRowKind: (id: string | number, movementId: number, body: MovementsReq.SavingsRowKindUpdate) =>
    j<SavingsRowsResponse>(`/api/accounts/${id}/savings-rows/${movementId}`, { method: "PUT", body: JSON.stringify(body) }),
  apvDeposits: (id: string | number) => j<ApvDepositsResponse>(`/api/accounts/${id}/state-bonus`),
  answerStateBonus: (id: string | number, movementId: number, body: MovementsReq.StateBonusAnswer) =>
    j<ApvDepositsResponse>(`/api/accounts/${id}/state-bonus/${movementId}`, { method: "PUT", body: JSON.stringify(body) }),
  accountValuations: (id: string | number) =>
    j<{ valuations: { id: number; as_of_date: string; value: number; currency: string }[] }>(
      `/api/accounts/${id}/valuations`
    ),
  createAccountValuation: (
    id: string | number,
    body: MovementsReq.ValuationUpsert
  ) =>
    j<{ ok: true }>(`/api/accounts/${id}/valuations`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  income: (unit: DisplayUnit) =>
    j<import("./types").FlowsIncomeResponse>(`/api/income?unit=${unit}`),
  patchWorkEarning: (id: number, body: FlowsReq.WorkEarningPatch) =>
    j<import("./types").FlowWorkEarningRow>(`/api/work-earnings/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  patchIncomeMovement: (movementId: number, body: FlowsReq.IncomeMovementPatch) =>
    j<{
      movement_id: number;
      excluded: boolean;
      force_include: boolean;
      income_kind: import("./types").IncomeKind | null;
      note: string | null;
    }>(`/api/income/movements/${movementId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  markOutsideDeposits: (body: FlowsReq.OutsideDepositsMark) =>
    j<{ marked: number }>("/api/income/outside-deposits", { method: "POST", body: JSON.stringify(body) }),
  unmarkOutsideDeposits: (body: FlowsReq.OutsideDepositsUndo) =>
    j<{ unmarked: number }>("/api/income/outside-deposits/undo", { method: "POST", body: JSON.stringify(body) }),
  forceIncludeIncomeMovement: (movementId: number) =>
    j<{ ok: true; movement_id: number; force_include: true }>(
      `/api/income/movements/${movementId}/force-include`,
      { method: "POST" }
    ),
  markIncomeRefund: (movementId: number, categorySlug?: string) =>
    j<{ ok: true; movement_id: number }>(`/api/income/movements/${movementId}/refund`, {
      method: "POST",
      body: JSON.stringify(categorySlug ? { category_slug: categorySlug } : {}),
    }),
  unmarkIncomeRefund: (movementId: number) =>
    j<{ ok: true; movement_id: number }>(`/api/income/movements/${movementId}/refund`, { method: "DELETE" }),
  restoreIncomeMovement: (movementId: number) =>
    j<{ ok: true; movement_id: number }>(
      `/api/income/movements/${movementId}/restore`,
      { method: "POST" }
    ),
  flowsDeposits: (unit: DisplayUnit) =>
    j<import("./types").FlowsDepositsResponse>(`/api/flows/deposits?unit=${encodeURIComponent(unit)}`),
  flowsPl: (unit: DisplayUnit, days?: number) => {
    const q = new URLSearchParams({ unit });
    if (days != null) q.set("days", String(days));
    return j<import("./types").FlowsPlResponse>(`/api/flows/pl?${q.toString()}`);
  },
  flowsOverview: (unit: DisplayUnit, installmentMode: "split" | "total", days?: number) => {
    const q = new URLSearchParams({ unit, installment_mode: installmentMode });
    if (days != null) q.set("days", String(days));
    return j<import("./types").FlowsOverviewResponse>(`/api/flows/overview?${q.toString()}`);
  },
  /** What is coming up, by date: `months` months from the current one. */
  /** `from` (YYYY-MM): the window's first month; null = the current month. */
  calendar: (unit: DisplayUnit, from: string | null, months: number) =>
    j<import("./types").CalendarDto>(
      `/api/calendar?${new URLSearchParams({ unit, ...(from == null ? null : { from }), months: String(months) }).toString()}`
    ),
  flowsDepositsReconciliation: (unit: DisplayUnit) =>
    j<import("./types").DepositsReconciliationPayload>(
      `/api/flows/deposits/reconciliation?unit=${encodeURIComponent(unit)}`
    ),
  confirmCapitalReturn: (body: FlowsReq.CapitalReturnConfirm) =>
    j<{ linked: number }>("/api/flows/deposits/reconciliation/returns", { method: "POST", body: JSON.stringify(body) }),
  confirmCashWithdrawal: (body: FlowsReq.CashWithdrawalConfirm) =>
    j<{ shared_clp: number }>("/api/flows/deposits/reconciliation/cash", { method: "POST", body: JSON.stringify(body) }),
  removeCashDeposit: (body: FlowsReq.CashDepositRemove) =>
    j<{ shared_clp: number }>("/api/flows/deposits/reconciliation/cash/remove", { method: "POST", body: JSON.stringify(body) }),
  cashDepositSearch: (withdrawalId: number, unit: DisplayUnit) =>
    j<import("./types").CashDepositSearchPayload>(
      `/api/flows/deposits/reconciliation/cash/search?withdrawal=${withdrawalId}&unit=${encodeURIComponent(unit)}`
    ),
  confirmDepositLine: (body: FlowsReq.DepositLineConfirm) =>
    j<{ transfer_movement_id: number | null }>("/api/flows/deposits/reconciliation/bank-line", { method: "POST", body: JSON.stringify(body) }),
  undoCapitalReturn: (body: FlowsReq.CapitalReturnUndo) =>
    j<{ removed: number }>("/api/flows/deposits/reconciliation/returns/undo", { method: "POST", body: JSON.stringify(body) }),
  flowsRealEstateExpenses: () =>
    j<import("./types").RealEstateExpensesResponse>("/api/flows/expenses/real-estate"),
  realEstateExpenseLinkCandidates: (expenseEntryId: number) =>
    j<{ candidates: import("./types").RealEstateLinkCandidateDto[] }>(
      `/api/flows/expenses/real-estate/candidates?expense_entry_id=${expenseEntryId}`
    ),
  linkRealEstateExpense: (body: FlowsReq.RealEstateLinkPut) =>
    j<import("./types").RealEstateExpenseLinkDto>("/api/flows/expenses/real-estate/links", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  unmatchRealEstateExpense: (expenseEntryId: number) =>
    j<void>(`/api/flows/expenses/real-estate/links/${expenseEntryId}`, { method: "DELETE" }),
  realEstateUnlinkedPurchases: (params: {
    q?: string;
    place?: string;
    kind?: string;
    category?: string;
  }) => {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v) usp.set(k, v);
    }
    return j<{ purchases: import("./types").RealEstateUnlinkedPurchaseDto[] }>(
      `/api/flows/expenses/real-estate/unlinked-purchases?${usp.toString()}`
    );
  },
  createRealEstatePlace: (body: FlowsReq.RealEstatePlaceCreate) =>
    j<import("./types").RealEstatePlaceDto>("/api/flows/expenses/real-estate/places", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  setRealEstatePlaceDfl2: (
    slug: string,
    body: FlowsReq.RealEstatePlaceDfl2Patch
  ) =>
    j<import("./types").RealEstatePlaceDto>(
      `/api/flows/expenses/real-estate/places/${encodeURIComponent(slug)}/dfl2`,
      { method: "PATCH", body: JSON.stringify(body) }
    ),
  incomeRentPlaces: () => j<import("./types").IncomeRentPlacesResponse>("/api/income/rent-places"),
  realEstatePropertyAccounts: () =>
    j<{ accounts: { id: number; name: string }[] }>(
      "/api/flows/expenses/real-estate/property-accounts"
    ),
  assignRealEstatePurchase: (body: {
    purchase_key: string;
    account_slug: import("./types").ExpenseApartmentSlug;
    kind: string;
    bill_month?: string;
  }) =>
    j<{ expense_entry_id: number }>("/api/flows/expenses/real-estate/assign", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateRealEstateMonthsCovered: (expenseEntryId: number, body: FlowsReq.RealEstateMonthsCoveredPatch) =>
    j<void>(`/api/flows/expenses/real-estate/entries/${expenseEntryId}/months-covered`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  updateRealEstateBillMonth: (expenseEntryId: number, body: FlowsReq.RealEstateBillMonthPatch) =>
    j<void>(`/api/flows/expenses/real-estate/entries/${expenseEntryId}/bill-month`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  updateRealEstateConsumption: (expenseEntryId: number, body: FlowsReq.RealEstateConsumptionPatch) =>
    j<void>(`/api/flows/expenses/real-estate/entries/${expenseEntryId}/consumption`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteRealEstateExpenseEntry: (expenseEntryId: number) =>
    j<void>(`/api/flows/expenses/real-estate/entries/${expenseEntryId}`, { method: "DELETE" }),
  /** Expense lines of one selector (a facturación, a list, a big group), in `unit`. */
  flowsExpenseLines: (
    unit: DisplayUnit,
    selector: import("./types").FlowsExpenseLinesSelector,
    page?: { page: number; pageSize: number }
  ) => {
    const q = new URLSearchParams({ unit });
    switch (selector.kind) {
      case "facturacion":
        q.set("account_id", String(selector.account_id));
        q.set("billing_month", selector.billing_month);
        break;
      case "uncategorized":
      case "deposit_matched":
        q.set("list", selector.kind);
        break;
      case "big_group":
        q.set("big_group", selector.slug);
        break;
    }
    if (selector.kind !== "facturacion" && selector.include_pre_tax) q.set("include_pre_tax", "1");
    if (page) {
      q.set("page", String(page.page));
      q.set("page_size", String(page.pageSize));
    }
    return j<import("./types").FlowsExpenseLinesResponse>(`/api/flows/expenses/lines?${q.toString()}`);
  },
  flowsExpensesSummary: (unit: DisplayUnit) =>
    j<import("./types").FlowsExpensesSummaryResponse>(
      `/api/flows/expenses/summary?unit=${encodeURIComponent(unit)}`
    ),
  /** The Expenses page by spending day (chart, day strip, months with calendar days and matrix cells). */
  flowsExpensesSpent: (params: import("./types").ExpensesSpentParams) =>
    j<import("./types").FlowsExpensesSpentResponse>(`/api/flows/expenses/spent?${expensesSpentQuery(params).toString()}`),
  /** The lines that count toward a month (or a day of it, or one category) by spending day. */
  flowsExpensesSpentLines: (
    params: import("./types").ExpensesSpentParams,
    sel: { month: string; day: string | null; category: string | null }
  ) => {
    const q = expensesSpentQuery(params);
    q.delete("range");
    q.set("month", sel.month);
    if (sel.day) q.set("day", sel.day);
    if (sel.category) q.set("category", sel.category);
    return j<import("./types").FlowsExpensesSpentLinesResponse>(`/api/flows/expenses/spent/lines?${q.toString()}`);
  },

  assignCcExpenseLineCategory: (lineId: number, body: FlowsReq.ExpenseLineCategoryPatch) =>
    j<{ category_slug: string; unique: boolean; merchant_key: string; purchase_key: string }>(
      `/api/flows/expenses/lines/${lineId}/category`,
      { method: "PATCH", body: JSON.stringify(body) }
    ),
  patchCcExpensePurchaseNote: (body: FlowsReq.PurchaseNotePatch) =>
    j<{ account_id: number; purchase_key: string; notes: string }>(
      "/api/flows/expenses/purchase-notes",
      { method: "PATCH", body: JSON.stringify(body) }
    ),
  expenseLinePieces: (source: "cc" | "checking", lineId: number) =>
    j<import("./types").ExpenseLinePieces>(
      `/api/flows/expenses/line-pieces?source=${source}&line_id=${lineId}`
    ),
  putExpenseLinePieces: (body: FlowsReq.ExpenseLinePiecesPut) =>
    j<import("./types").ExpenseLinePieces>("/api/flows/expenses/line-pieces", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  /** A shipment closed by hand (`routes/shipments.ts`): it arrived today (Chile) or it will not come. */
  markShipmentDelivered: (id: number) =>
    j<{ id: number; state: string }>(`/api/shipments/${id}/delivered`, { method: "POST", body: JSON.stringify({}) }),
  setShipmentDate: (id: number, date: string) =>
    j<{ id: number; state: string }>(`/api/shipments/${id}/date`, { method: "POST", body: JSON.stringify({ date } satisfies SetShipmentDateInput) }),
  setShipmentTracking: (id: number, body: SetShipmentTrackingInput) =>
    j<{ id: number; state: string }>(`/api/shipments/${id}/tracking`, { method: "POST", body: JSON.stringify(body) }),
  shipmentCarriers: () => j<ShipmentCarriersDto>("/api/shipments/carriers"),
  cancelShipment: (id: number) => j<{ id: number; state: string }>(`/api/shipments/${id}/cancel`, { method: "POST", body: JSON.stringify({}) }),
  incomeRegimes: () => j<IncomeRegimesResponse>("/api/income/regimes"),
  simulateIncomeRegime: (body: IncomeRegimeSimulateBody) =>
    j<IncomeRegimeSimulateResponse>("/api/income/regimes/simulate", { method: "POST", body: JSON.stringify(body), computeOnly: true }),
  createIncomeRegime: (body: IncomeRegimeBody) =>
    j<IncomeRegimeViewDto>("/api/income/regimes", { method: "POST", body: JSON.stringify(body) }),
  updateIncomeRegime: (id: number, body: IncomeRegimeBody) =>
    j<IncomeRegimeViewDto>(`/api/income/regimes/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteIncomeRegime: (id: number) => j<void>(`/api/income/regimes/${id}`, { method: "DELETE" }),
  uploadPayslip: (file: File, password: string) => {
    const form = new FormData();
    form.append("file", file);
    if (password !== "") form.append("password", password);
    return jForm<PayslipPageAnswer>("/api/income/payslips/upload", form);
  },
  confirmPayslip: (body: PayslipConfirm) => j<PayslipPageAnswer>("/api/income/payslips", { method: "POST", body: JSON.stringify(body) }),
  payslipsWaiting: () => j<PayslipsWaitingResponse>("/api/income/payslips/waiting"),
  discardPayslip: (id: string) => j<void>("/api/income/payslips/discard", { method: "POST", body: JSON.stringify({ id }) }),
  createManualExpense: (body: FlowsReq.ManualExpenseRequest) =>
    j<{ id: number }>("/api/flows/expenses/manual", { method: "POST", body: JSON.stringify(body) }),
  updateManualExpense: (id: number, body: FlowsReq.ManualExpenseRequest) =>
    j<{ ok: boolean }>(`/api/flows/expenses/manual/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteManualExpense: (id: number) =>
    j<void>(`/api/flows/expenses/manual/${id}`, { method: "DELETE" }),
  postVendorBranchChoice: (body: FlowsReq.VendorBranchChoice) =>
    j<{ ok: boolean }>("/api/flows/expenses/vendor-branch-choice", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** The purchases a refund may pay back (the row's «Reembolso de…»). */
  refundCandidates: (unit: DisplayUnit, ref: RefundLineRef, search: string) =>
    j<import("./types").RefundCandidatesResponse>(
      `/api/flows/expenses/refund-candidates?${new URLSearchParams({ unit, ...refundLineParams(ref), q: search })}`
    ),
  linkRefund: (body: FlowsReq.RefundLinkPut) =>
    j<{ ok: true }>("/api/flows/expenses/refund-links", { method: "PUT", body: JSON.stringify(body) }),
  unlinkRefund: (ref: RefundLineRef) =>
    j<void>(`/api/flows/expenses/refund-links?${new URLSearchParams(refundLineParams(ref))}`, { method: "DELETE" }),
  putCcExpensePurchaseBigGroup: (body: FlowsReq.PurchaseBigGroupPut) =>
    j<{ purchase_key: string; group_slug: string | null }>(
      "/api/flows/expenses/purchase-big-group",
      { method: "PUT", body: JSON.stringify(body) }
    ),
  createCcExpenseBigGroup: (label: string) =>
    j<import("./types").CcExpenseBigGroupDto>(
      "/api/flows/expenses/big-groups",
      { method: "POST", body: JSON.stringify({ label }) }
    ),
  renameCcExpenseBigGroup: (slug: string, label: string) =>
    j<import("./types").CcExpenseBigGroupDto>(
      `/api/flows/expenses/big-groups/${encodeURIComponent(slug)}`,
      { method: "PATCH", body: JSON.stringify({ label }) }
    ),
  deleteCcExpenseBigGroup: (slug: string) =>
    j<void>(
      `/api/flows/expenses/big-groups/${encodeURIComponent(slug)}`,
      { method: "DELETE" }
    ),
  // Equity closes and fund cuotas come back in the display unit; the rate series are facts.
  marketSeries: (unit: DisplayUnit) =>
    j<import("./types").MarketSeriesResponse>(
      !isHomeCurrency(unit) ? `/api/market-series?unit=${encodeURIComponent(unit)}` : "/api/market-series"
    ),
  mortgageUfReminder: () =>
    j<import("./types").MortgageUfReminder>("/api/reminders/mortgage-uf"),
  // The rate rows are facts in their own quote; the instruments come back in the display unit.
  ratesGlance: (unit: DisplayUnit) =>
    j<import("./types").RatesGlanceResponse>(
      !isHomeCurrency(unit) ? `/api/rates/glance?unit=${encodeURIComponent(unit)}` : "/api/rates/glance"
    ),
  fxBidAskGaps: () => j<import("./types").FxBidAskGapsResponse>("/api/fx/bid-ask/gaps"),
  upsertFxBidAsk: (date: string, buy_clp_per_usd: number, sell_clp_per_usd: number) =>
    j<{ ok: boolean }>("/api/fx/bid-ask", {
      method: "POST",
      body: JSON.stringify({ date, buy_clp_per_usd, sell_clp_per_usd }),
    }),
  liveQuotesStamp: (since: string | null) =>
    j<{ stamp: string | null; moves: LiveQuoteMoves | null; client_build: string | null }>(
      since == null ? "/api/live-quotes/stamp" : `/api/live-quotes/stamp?since=${encodeURIComponent(since)}`
    ),
  // Values come back in the display unit (server-side conversion); CLP is the default.
  marketTicker: (unit: DisplayUnit) =>
    j<import("./types").MarketTickerResponse>(
      !isHomeCurrency(unit) ? `/api/market-ticker?unit=${encodeURIComponent(unit)}` : "/api/market-ticker"
    ),
  watchlist: (unit: DisplayUnit) =>
    j<import("./types").WatchlistResponse>(!isHomeCurrency(unit) ? `/api/watchlist?unit=${encodeURIComponent(unit)}` : "/api/watchlist"),
  patchWatchlistRow: (id: number, body: { show_in_marquee?: number; sort_order?: number }) =>
    j<import("./types").WatchlistRow>(`/api/watchlist/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  searchWatchlistSymbols: (q: string) =>
    j<{ results: import("./types").WatchlistSymbolSearchResult[] }>(
      `/api/watchlist/search?q=${encodeURIComponent(q)}`
    ),
  addWatchlistTicker: (ticker: string) =>
    j<import("./types").WatchlistRow>("/api/watchlist", {
      method: "POST",
      body: JSON.stringify({ ticker }),
    }),
  deleteWatchlistRow: (id: number) =>
    j<{ ok: boolean }>(`/api/watchlist/${id}`, { method: "DELETE" }),
  messagesUnreadCount: () => j<{ count: number }>("/api/messages/unread-count"),
  /** Both kinds of message that no queue job caused (a job's are on its row of the job queue). */
  unattachedMessages: () => j<import("./types").AppMessagesResponse>("/api/messages?job=none"),
  messagesAttention: () => j<import("./types").AppMessagesAttentionResponse>("/api/messages/attention"),
  /** What each broker sells, by issuer country and estate-tax situs (server `brokerCatalogIssuers.ts`). */
  brokerCatalogIssuers: (market: import("./types").CatalogMarketFilter, buyable: import("./types").CatalogBuyableFilter) =>
    j<import("./types").BrokerCatalogIssuersResponse>(`/api/broker-catalogs/issuers?market=${market}&buyable=${buyable}`),
  /** Which ticker each company name of the brokers' mails is (server `brokerFundNames.ts`), and the person's answer to one. */
  brokerFundNames: () => j<import("./types").BrokerFundNamesResponse>("/api/broker-fund-names"),
  answerBrokerFundName: (body: BrokerFundNameAnswerInput) =>
    j<import("./types").BrokerFundNameDto>("/api/broker-fund-names", { method: "PUT", body: JSON.stringify(body) }),
  /** Two card accounts a person says are one card. */
  joinCardAccounts: (body: CardAccountsJoin) => j<{ account_id: number }>("/api/credit-cards/join", { method: "POST", body: JSON.stringify(body) }),
  /** Two card accounts a person says are two cards. */
  keepCardsApart: (body: CardAccountsJoin) => j<{ ok: true }>("/api/credit-cards/two-cards", { method: "POST", body: JSON.stringify(body) }),
  usageReport: (days: import("./types").UsageReportWindow) =>
    j<import("./types").UsageReport>(`/api/usage/report?days=${days}`),
  usageEndpointTrend: (
    series: import("./types").UsageEndpointSeries,
    days: import("./types").UsageReportWindow
  ) =>
    j<import("./types").UsageEndpointTrend>(
      `/api/usage/endpoint-trend?${new URLSearchParams({ ...series, days: String(days) })}`
    ),
  markMessagesRead: () => j<{ marked: number }>("/api/messages/mark-read", { method: "POST" }),
  /** One notification read (a one-shot notice on the Activity page). */
  markMessageRead: (id: number) => j<{ marked: number }>(`/api/messages/${id}/read`, { method: "POST" }),
  /** End an open condition by hand: its open notifications are resolved and read. */
  resolveMessageCondition: (body: SyncReq.ResolveMessageCondition) =>
    j<import("./types").AppMessagesResolveResponse>("/api/messages/resolve", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** «Investigate now» on one open condition (condition triage, docs/condition-triage-plan.md §3.4). */
  conditionTriageNow: (body: ConditionReq.ConditionTriageNowInput) =>
    j<unknown>("/api/conditions/triage", { method: "POST", body: JSON.stringify(body) }),
  /** The user's answers to a finding's questions, and a free note; queues an investigation. */
  conditionAnswers: (body: ConditionReq.ConditionAnswersInput) =>
    j<unknown>("/api/conditions/answers", { method: "POST", body: JSON.stringify(body) }),
  /** Preview (`dry_run`) or apply one option of a finding. */
  conditionFindingApply: (id: number, body: ConditionReq.ConditionFindingApplyInput) =>
    j<import("nw-tracker-contracts/dto/conditionFindings").ConditionFindingApplyResponse>(
      `/api/conditions/findings/${id}/apply`,
      { method: "POST", body: JSON.stringify(body), computeOnly: body.dry_run }
    ),
  conditionFindingUndo: (id: number) => j<unknown>(`/api/conditions/findings/${id}/undo`, { method: "POST" }),
  conditionFindingDismiss: (id: number) => j<unknown>(`/api/conditions/findings/${id}/dismiss`, { method: "POST" }),
  conditionFindingDisclosure: (id: number, body: ConditionReq.ConditionDisclosureInput) =>
    j<unknown>(`/api/conditions/findings/${id}/disclosure`, { method: "POST", body: JSON.stringify(body) }),
  /** One option's fix review (404 = none yet, null). */
  conditionFixReview: async (id: number, option: ConditionReq.TriageOptionId) => {
    try {
      return await j<import("nw-tracker-contracts/dto/conditionFindings").ConditionFixReviewDto>(
        `/api/conditions/findings/${id}/review?option=${option}`
      );
    } catch (e) {
      if (e instanceof ApiStatusError && e.status === 404) return null;
      throw e;
    }
  },
  conditionFixReviewBuild: (id: number, option: ConditionReq.TriageOptionId) =>
    j<import("nw-tracker-contracts/dto/conditionFindings").ConditionFixReviewDto>(`/api/conditions/findings/${id}/review`, {
      method: "POST",
      body: JSON.stringify({ option }),
    }),
  conditionFixReviewAcknowledge: (id: number, option: ConditionReq.TriageOptionId) =>
    j<unknown>(`/api/conditions/findings/${id}/review/acknowledge`, { method: "POST", body: JSON.stringify({ option }) }),
  conditionAutoFixes: () =>
    j<import("nw-tracker-contracts/dto/conditionFindings").ConditionAutoFixesResponse>("/api/conditions/auto-fixes"),
  conditionFixPatternMode: (pattern: string, body: ConditionReq.TriageFixPatternPatchInput) =>
    j<unknown>(`/api/conditions/fix-patterns/${encodeURIComponent(pattern)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  syncStatus: () => j<import("./types").SyncStatusResponse>("/api/sync/status"),
  syncForceStale: (source: import("./types").SyncSourceId) =>
    j<import("./types").SyncStatusResponse>("/api/sync/force-stale", {
      method: "POST",
      body: JSON.stringify({ source }),
    }),
  ingestRunsStatus: () => j<import("./types").IngestRunsStatusResponse>("/api/import-sync/ingest-runs"),
  ingestCatalog: () => j<import("./types").IngestCatalogResponse>("/api/import-sync/ingest-catalog"),
  ingestRunPipeline: (id: number) => j<import("./types").IngestRunPipelineResponse>(`/api/import-sync/ingest-runs/${id}/pipeline`),
  startIngestRun: (kind: import("./types").IngestRunKind) =>
    j<import("./types").IngestRunsStatusResponse>("/api/import-sync/ingest-runs", {
      method: "POST",
      body: JSON.stringify({ kind }),
    }),
  /** Run one unit of a poll alone, now; queued like a run (202 with the job). */
  startIngestUnitRun: (poll: import("./types").IngestPollKind, unit: string) =>
    j<{ job_id: number; coalesced: boolean }>("/api/import-sync/ingest-units", {
      method: "POST",
      body: JSON.stringify({ poll, unit }),
    }),
  jobQueue: () => j<import("./types").JobQueueResponse>("/api/import-sync/jobs"),
  activityFeed: () => j<import("./types").ActivityFeedResponse>("/api/activity/feed"),
  cancelJob: (id: number) => j<import("./types").JobQueueResponse>(`/api/import-sync/jobs/${id}/cancel`, { method: "POST" }),
  retryJob: (id: number) => j<import("./types").JobQueueResponse>(`/api/import-sync/jobs/${id}/retry`, { method: "POST" }),
  importSyncDocumentCoverage: () =>
    j<import("./types").ImportSyncDocumentCoverageResponse>(
      "/api/import-sync/document-coverage"
    ),
  /** `sheetHref` is a cell's server-built `document.sheet_href`. */
  importSyncSheetPreview: (sheetHref: string) => j<import("./types").ImportSyncSheetPreviewResponse>(sheetHref),
  genericUniqueMerchants: () =>
    j<import("./types").GenericUniqueMerchantsResponse>(
      "/api/import-sync/generic-unique-merchants"
    ),
  createGenericUniqueMerchant: (merchant: string) =>
    j<import("./types").GenericUniqueMerchantMutationResponse>(
      "/api/import-sync/generic-unique-merchants",
      { method: "POST", body: JSON.stringify({ merchant }) }
    ),
  updateGenericUniqueMerchant: (id: number, merchant: string) =>
    j<import("./types").GenericUniqueMerchantMutationResponse>(
      `/api/import-sync/generic-unique-merchants/${id}`,
      { method: "PATCH", body: JSON.stringify({ merchant }) }
    ),
  deleteGenericUniqueMerchant: (id: number) =>
    j<void>(`/api/import-sync/generic-unique-merchants/${id}`, { method: "DELETE" }),
  projections: (unit: DisplayUnit, overrides: import("./projectionsOverrides").ProjectionOverrides) => {
    const qs = new URLSearchParams();
    if (!isHomeCurrency(unit)) qs.set("unit", unit);
    for (const [k, v] of Object.entries(overrides)) {
      if (v != null) qs.set(k, String(v));
    }
    const q = qs.toString();
    return j<import("./types").ProjectionsResponse>(`/api/projections${q ? `?${q}` : ""}`);
  },
  wealthPercentile: (unit: DisplayUnit) =>
    j<import("./types").WealthPercentileResponse>(
      !isHomeCurrency(unit) ? `/api/wealth-percentile?unit=${encodeURIComponent(unit)}` : "/api/wealth-percentile"
    ),
  benchmarks: () =>
    j<{ benchmarks: import("./types").BenchmarkOption[]; default_benchmark: string | null }>("/api/benchmarks"),
  /** The mortgage payments list's prepaid-vs-invested block for a benchmark other than the bundle's default. */
  deptoPrepayments: (accountId: number, benchmark: string, unit: DisplayUnit) =>
    j<import("./types").DeptoPrepayBlockDto | null>(
      `/api/accounts/${accountId}/depto-prepayments?${new URLSearchParams({ benchmark, unit }).toString()}`
    ),
  /** The mortgage group's merged payments list: its prepaid-vs-invested column. */
  mortgageGroupPrepayments: (slug: string, benchmark: string, unit: DisplayUnit) =>
    j<import("./types").DeptoPrepayBlockDto | null>(
      `/api/portfolio-groups/${encodeURIComponent(slug)}/mortgage-prepayments?${new URLSearchParams({ benchmark, unit }).toString()}`
    ),
  benchmarkComparison: (
    scope: { accountId: number } | { portfolioGroup: string },
    benchmark: string,
    unit: DisplayUnit
  ) => {
    const qs = new URLSearchParams({ benchmark, unit });
    if ("accountId" in scope) qs.set("account_id", String(scope.accountId));
    else qs.set("portfolio_group", scope.portfolioGroup);
    return j<import("./types").BenchmarkComparisonPayload | null>(
      `/api/benchmark-comparison?${qs.toString()}`
    );
  },
  taxResidency: () => j<{ periods: import("./types").TaxResidencyPeriodDto[] }>("/api/tax-residency"),
  declareTaxResidency: (body: { jurisdiction: import("./types").TaxJurisdiction; from: string; note: string | null }) =>
    j<import("./types").TaxResidencyPeriodDto>("/api/tax-residency", { method: "POST", body: JSON.stringify(body) }),
  deleteTaxResidency: (id: number) => j<void>(`/api/tax-residency/${id}`, { method: "DELETE" }),
  taxReturn: (taxYear: number | null) =>
    j<import("./types").TaxReturnResponse>(
      `/api/tax-return${taxYear != null ? `?tax_year=${taxYear}` : ""}`
    ),
  taxReturnYears: () => j<import("./types").TaxReturnYearsResponse>("/api/tax-return/years"),
  usTaxReturn: (taxYear: number) =>
    j<import("./types").UsTaxReturnResponse>(`/api/tax-return/us?tax_year=${taxYear}`),
  usEstateExposure: () => j<import("./types").UsEstateExposureResponse>("/api/tax/us-estate-exposure"),
  dj1929: (taxYear: number) => j<import("./types").Dj1929Payload>(`/api/tax-return/dj1929?tax_year=${taxYear}`),
  movementMirrorCandidates: () =>
    j<import("./types").MovementMirrorCandidatesResponse>("/api/movement-mirrors/candidates"),
  convertMovementMirrors: (pairs: import("./types").MirrorPairRef[]) =>
    j<{ converted: { transfer_movement_id: number }[]; refused: import("./types").RefusedMirrorPair[] }>("/api/movement-mirrors/convert", {
      method: "POST",
      body: JSON.stringify({ pairs }),
    }),
  convertCcPaymentMirrors: (pairs: import("./types").CcPaymentMirrorRefDto[]) =>
    j<{ converted: { transfer_movement_id: number }[] }>(
      "/api/movement-mirrors/convert-cc-payments",
      { method: "POST", body: JSON.stringify({ pairs }) }
    ),
  rejectMovementMirrors: (pairs: import("./types").MirrorPairRef[]) =>
    j<{ rejected: number }>("/api/movement-mirrors/reject", {
      method: "POST",
      body: JSON.stringify({ pairs }),
    }),
  undoAutomaticMovementMirror: (transferMovementId: number) =>
    j<import("./types").MirrorPairRef>("/api/movement-mirrors/undo-automatic", {
      method: "POST",
      body: JSON.stringify({ transfer_movement_id: transferMovementId }),
    }),
  undoConfirmedMovementMirror: (transferMovementId: number, pairWithMovementId: number | null) =>
    j<import("./types").MirrorPairRef & { transfer_movement_id: number | null }>("/api/movement-mirrors/undo-confirmed", {
      method: "POST",
      body: JSON.stringify({ transfer_movement_id: transferMovementId, pair_with_movement_id: pairWithMovementId }),
    }),
  unlinkHandDeposit: (debitMovementId: number, depositMovementId: number) =>
    j<import("nw-tracker-contracts/requests/mirrors").UnlinkHandDepositRequest>("/api/movement-mirrors/unlink-deposit", {
      method: "POST",
      body: JSON.stringify({ debit_movement_id: debitMovementId, deposit_movement_id: depositMovementId }),
    }),
  unrejectMovementMirrors: (pairs: import("./types").MirrorPairRef[]) =>
    j<{ removed: number }>("/api/movement-mirrors/unreject", {
      method: "POST",
      body: JSON.stringify({ pairs }),
    }),
  groceriesSummary: () => j<import("./types/groceries").GroceriesSummary>("/api/groceries/summary"),
  groceriesInflation: () => j<import("./types/groceries").GroceryInflationResponse>("/api/groceries/inflation"),
  groceriesProductHistory: (productId: number) =>
    j<{
      rows: import("./types/groceries").ProductHistoryRow[];
      heterogeneous_packages: boolean;
    }>(`/api/groceries/products/${productId}/history`),
  groceriesReceiptItems: (receiptId: number) =>
    j<{ items: import("./types/groceries").GroceryReceiptItemRow[] }>(
      `/api/groceries/receipts/${receiptId}/items`
    ),
  groceriesProductDetail: (productId: number) =>
    j<import("./types/groceries").GroceryProductDetail>(`/api/groceries/products/${productId}`),
  groceriesUpdateProduct: (productId: number, body: GroceriesReq.GroceryProductPatch) =>
    j<import("./types/groceries").GroceryProductDetail>(`/api/groceries/products/${productId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  groceriesMergeProduct: (productId: number, intoProductId: number) =>
    j<{ aliases_moved: number; items_restamped: number }>(
      `/api/groceries/products/${productId}/merge`,
      { method: "POST", body: JSON.stringify({ into_product_id: intoProductId }) }
    ),
  groceriesBrands: () =>
    j<{ brands: import("./types/groceries").GroceryBrandRow[] }>("/api/groceries/brands"),
  groceriesUpdateAlias: (
    aliasId: number,
    body: GroceriesReq.GroceryAliasPatch
  ) =>
    j<{ ok: boolean }>(`/api/groceries/aliases/${aliasId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  groceriesClassify: (body: GroceriesReq.GroceryClassify) =>
    j<{ product_id: number; aliases: number; stamped: number }>("/api/groceries/classify", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** Receipt photos the ingest service holds (server `groceryReceiptUploads.ts`). */
  groceriesReceiptPhotos: () =>
    j<import("nw-tracker-contracts/groceryReceiptUploads").GroceryReceiptPhotosPayload>("/api/groceries/receipt-photos"),
  groceriesUploadReceiptPhoto: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    // When the phone took it: orders the staged documents (never a purchase day).
    if (file.lastModified > 0) form.append("last_modified", new Date(file.lastModified).toISOString());
    return jForm<import("nw-tracker-contracts/groceryReceiptUploads").GroceryReceiptPhotoUploadResult>("/api/groceries/receipt-photos", form);
  },
  groceriesRetryReceiptPhoto: (dir: string) =>
    j<{ import: import("nw-tracker-contracts/groceryReceiptUploads").GroceryReceiptImportStart }>(
      `/api/groceries/receipt-photos/${encodeURIComponent(dir)}/retry`,
      { method: "POST" }
    ),
  groceriesRemoveReceiptPhoto: (dir: string) =>
    j<{ ok: boolean }>(`/api/groceries/receipt-photos/${encodeURIComponent(dir)}`, { method: "DELETE" }),
  groceriesReceiptPhotoThumbnailHref: (dir: string) =>
    apiHref(`/api/groceries/receipt-photos/${encodeURIComponent(dir)}/thumbnail`),
};

