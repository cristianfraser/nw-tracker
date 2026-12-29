import type { Page, Response } from "playwright-core";
import type { Recorder } from "../capture.js";
import { APP_ORIGIN, HOME_URL, SELECTOR } from "./routes.js";
import { isRacionalCashResult, isRacionalPositionsResult, racionalCashBalance, racionalHoldings, type RacionalHoldingsRead } from "./holdingsRead.js";
import { settle } from "../wait.js";
import { log, logStep } from "../log.js";
import { reportKeyedNotices } from "../stepResult.js";
import { normalizeRacionalListRowKey, racionalListRowKey, type RacionalScrapedRow } from "./movements.js";
import {
  isRacionalDetailResultFor,
  isRacionalMovementsListResult,
  racionalDividendRecord,
  racionalMovementsListPage,
  racionalRenderedAmount,
  racionalTradeFill,
  racionalTypeNeedsDetail,
  racionalWithdrawalLiquidation,
  serverFnResult,
  stagedRowFromListRow,
  type RacionalApiListPage,
} from "./appData.js";
import { gotoOnceMore } from "../navigation.js";
import { racionalRowsComplete } from "./stagedReads.js";
import { RACIONAL_SEARCH_PAGE, RACIONAL_SEARCH_TYPE_ALL, walkRacionalCatalog, type RacionalCatalogWalk } from "./catalog.js";

/**
 * The crawl reads Racional's own data, not the page (since the 2026-11 rebuild, `appData.ts`):
 * opening «Movimientos» makes the app ask its server for the list (newest first, 100 rows), and
 * opening a movement asks for that movement's detail. Both answers are taken from the network as
 * the page receives them; the crawl never calls the server itself.
 *
 * Only navigation INSIDE the app asks: a page loaded by URL arrives with its data rendered on
 * the server, and no answer crosses the network (seen 2026-11-18). So the crawl opens the list
 * from the app's menu and each movement by clicking its row.
 */

/** A staged row (the importer's `RacionalScrapedRow`). */
export type RacionalMovementRow = RacionalScrapedRow;

/** Land on the app home and record whatever it loads. */
export async function openHome(page: Page, recorder: Recorder): Promise<number> {
  logStep("racional — home");
  await settle(page, 15_000);
  await recorder.screenshot(page, "home");
  return recorder.calls.length;
}

const LIST_WAIT_MS = 45_000;
const DETAIL_WAIT_MS = 30_000;

/** The decoded result of a server-function answer, or null for any other response. */
async function serverFnResultOf(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.url().startsWith(`${APP_ORIGIN}/_serverFn/`) || response.status() !== 200) return null;
  const body = await response.json().catch(() => null);
  return serverFnResult(body);
}

/** Run `act` (a navigation inside the app) and wait for the first server answer `accept` takes; the wait starts first. */
async function awaitResultDuring<T>(
  page: Page,
  act: () => Promise<void>,
  accept: (result: Record<string, unknown>) => T | null,
  timeoutMs: number,
  what: string,
): Promise<T> {
  // The predicate runs once per response, possibly concurrently: only a match writes, and an
  // answer that is ours but unreadable is kept as the error to throw (not a timeout).
  let accepted: T | null = null;
  let unreadable: unknown = null;
  const waiting = page.waitForResponse(
    async (response) => {
      const result = await serverFnResultOf(response).catch(() => null);
      if (result == null || accepted != null || unreadable != null) return false;
      try {
        const value = accept(result);
        if (value == null) return false;
        accepted = value;
      } catch (err) {
        unreadable = err;
      }
      return true;
    },
    { timeout: timeoutMs },
  );
  // Never left unhandled: an `act` that throws abandons the wait, which rejects later (its timeout, the context closing).
  waiting.catch(() => undefined);
  await act();
  try {
    await waiting;
  } catch {
    throw new Error(`racional: ${what} never arrived within ${timeoutMs / 1000}s`);
  }
  if (unreadable != null) throw unreadable;
  return accepted as T;
}

/** Whether a staged row is the one a stored cursor names (the cursor may carry a `pending-` state). */
function rowMatchesKey(row: RacionalMovementRow, storedKey: string): boolean {
  return racionalListRowKey(row) === normalizeRacionalListRowKey(storedKey);
}

/**
 * The rows strictly newer than the watermark row (the list is newest-first) and whether it was
 * found. Not found, or no watermark → every row: a first run, or more movements since the last
 * import than the first page holds.
 */
export function rowsAboveWatermark(
  rows: readonly RacionalMovementRow[],
  watermarkKey: string | null,
): { fresh: RacionalMovementRow[]; reached: boolean } {
  const cutoff = watermarkKey == null ? -1 : rows.findIndex((r) => rowMatchesKey(r, watermarkKey));
  return { fresh: cutoff >= 0 ? rows.slice(0, cutoff) : [...rows], reached: cutoff >= 0 };
}

/** Rows below the cursor one crawl opens again, at most. */
export const ROWS_ASKED_AGAIN_MAX = 10;

/**
 * The rows below the cursor of the days an earlier read lacks a row of, newest day first and each day whole, while no more
 * than {@link ROWS_ASKED_AGAIN_MAX} of them need opening. A day the page may cut (its oldest, with older pages) is left out.
 */
export function rowsAskedAgain(
  rows: readonly RacionalMovementRow[],
  freshCount: number,
  days: ReadonlySet<string>,
  olderPages: boolean,
): { day: string; indexes: number[] }[] {
  const oldest = rows.at(-1)?.occurred_on;
  let left = ROWS_ASKED_AGAIN_MAX;
  return [...days].sort().reverse().flatMap((day) => {
    if (olderPages && day === oldest) return [];
    const indexes = rows.flatMap((r, i) => (i >= freshCount && r.occurred_on === day ? [i] : []));
    const toOpen = indexes.filter((i) => racionalTypeNeedsDetail(rows[i]!.api_type ?? "")).length;
    if (indexes.length === 0 || toOpen > left) return [];
    left -= toOpen;
    return [{ day, indexes }];
  });
}

type RenderedRow = { label: string; amount: string };

/** The list's rendered rows in order: label and amount of every clickable row. */
async function renderedRows(page: Page): Promise<RenderedRow[]> {
  return page.evaluate(
    ({ row, label, amount }) =>
      Array.from(document.querySelectorAll(row))
        .map((el) => ({
          label: ((el.querySelector(label) as HTMLElement | null)?.innerText ?? "").trim(),
          amount: ((el.querySelector(amount) as HTMLElement | null)?.innerText ?? "").trim(),
        }))
        .filter((r) => r.label && r.amount),
    { row: SELECTOR.movementRow, label: SELECTOR.movementLabel, amount: SELECTOR.movementAmount },
  );
}

/** Wait (bounded) until the list shows at least `count` rows. */
async function waitForRenderedRows(page: Page, count: number): Promise<RenderedRow[]> {
  const deadline = Date.now() + 20_000;
  let rows = await renderedRows(page);
  while (rows.length < count && Date.now() < deadline) {
    await page.waitForTimeout(500);
    rows = await renderedRows(page);
  }
  return rows;
}

/**
 * Read one row's detail answer into the row, by clicking the row at its position in the list.
 * The rendered list is checked against the answer's rows up to that position (label and amount)
 * before the click, so a re-render can never open a neighbour. A detail that does not arrive
 * leaves the row `unopened`, never dropped: a dropped row lets the watermark pass it for good,
 * while a flagged one makes the importer look for it in the ledger and set aside its day only if it
 * would have to write it.
 */
async function readRowDetail(page: Page, rows: readonly RacionalMovementRow[], index: number): Promise<void> {
  const row = rows[index]!;
  const id = row.movement_id!;
  const type = row.api_type!;
  try {
    const rendered = await waitForRenderedRows(page, index + 1);
    for (let i = 0; i <= index; i += 1) {
      const r = rendered[i];
      if (!r || r.label !== rows[i]!.title || racionalRenderedAmount(r.amount) !== rows[i]!.amount) {
        throw new Error(`the rendered list does not match the answer at row ${i} (${r ? `${r.label} ${r.amount}` : "missing"})`);
      }
    }
    const result = await awaitResultDuring(
      page,
      () =>
        page
          .locator(SELECTOR.movementRow)
          .filter({ has: page.locator(SELECTOR.movementLabel) })
          .filter({ has: page.locator(SELECTOR.movementAmount) })
          .nth(index)
          .click(),
      (r) => (isRacionalDetailResultFor(r, id) ? r : null),
      DETAIL_WAIT_MS,
      `the detail of ${id}`,
    );
    if (type === "dividend") row.dividend = racionalDividendRecord(result, id);
    else if (type === "withdrawal") row.liquidation = racionalWithdrawalLiquidation(result, id);
    else row.fill = racionalTradeFill(result, id);
    row.detail_status = "opened";
  } catch (err) {
    row.detail_status = "unopened";
    row.detail_error = err instanceof Error ? err.message.split("\n")[0]! : String(err);
    log(`  could not read the detail of ${racionalListRowKey(row)} — ${row.detail_error}; staged as unopened`);
  }
  // Back to the list for the next row (history keeps it inside the app).
  if (!new URL(page.url()).pathname.replace(/\/$/, "").endsWith("/movements")) {
    await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => undefined);
  }
}

/**
 * Read the movements list, newest first, stopping at the watermark, and the detail of every new
 * row that needs one (a trade's fill, a dividend's breakdown, what a Retiro sold). The first page
 * holds 100 rows; a watermark below it stages the whole page and says so. The days of `askedDays` below the watermark are
 * read again; one not read whole is left out, since the read that lacks it still stands and this one must not.
 */
export async function openMovements(page: Page, recorder: Recorder, watermarkKey: string | null, askedDays: ReadonlySet<string>): Promise<string> {
  logStep("racional — movements");
  lastScrapedMovements = [];
  const before = recorder.calls.length;
  // The list is asked for only by a navigation inside the app: from the home, its menu link.
  if (new URL(page.url()).pathname.startsWith("/movements")) await gotoOnceMore(page, "Racional home", HOME_URL, { waitUntil: "domcontentloaded" });
  const listPage = await awaitResultDuring<RacionalApiListPage>(
    page,
    () => page.locator(SELECTOR.movementsLink).first().click(),
    (r) => (isRacionalMovementsListResult(r) ? racionalMovementsListPage(r) : null),
    LIST_WAIT_MS,
    "the movements list",
  );
  await settle(page, 8_000);
  await recorder.screenshot(page, "movements");
  const rows = listPage.rows.map(stagedRowFromListRow);

  const { fresh, reached } = rowsAboveWatermark(rows, watermarkKey);
  log(
    watermarkKey == null
      ? `movements: ${rows.length} row(s) (no watermark — staging the whole first page)`
      : reached
        ? `movements: ${fresh.length} new row(s) (reached watermark after ${rows.length} listed)`
        : `movements: WARNING watermark NOT reached — ${watermarkKey} is not among the ${rows.length} listed ` +
          `row(s)${listPage.next_cursor ? " (older pages exist)" : ""}: all of them are staged, and movements between ` +
          `the oldest of them and the watermark, if any, are missed`,
  );

  // `fresh` is a prefix of `rows`, so a fresh row's index is its position in the list.
  for (const [i, row] of fresh.entries()) {
    if (racionalTypeNeedsDetail(row.api_type ?? "")) await readRowDetail(page, rows, i);
  }

  const unopened = fresh.filter((r) => r.detail_status === "unopened").length;
  log(`movements: ${recorder.calls.length - before} API call(s) recorded`);
  // One keyed notice while crawls stage rows unopened; the first crawl that opens every new row ends it.
  reportKeyedNotices(
    "racional-detail",
    unopened > 0 ? [{ subject: "racional", text: `Racional: ${unopened} new movement row(s) staged unopened (the detail was not read); one no movement on file matches sets aside its day at the import.` }] : []
  );
  const again: RacionalMovementRow[] = [];
  for (const { day, indexes } of rowsAskedAgain(rows, fresh.length, askedDays, listPage.next_cursor != null)) {
    for (const i of indexes) if (racionalTypeNeedsDetail(rows[i]!.api_type ?? "")) await readRowDetail(page, rows, i);
    const ofDay = indexes.map((i) => rows[i]!);
    const whole = racionalRowsComplete(ofDay);
    log(`movements: ${day} asked for again (${ofDay.length} row(s)) — ${whole ? "read whole" : "still not whole, left out"}`);
    if (whole) again.push(...ofDay.map((r) => ({ ...r, asked_again: true as const })));
  }
  lastScrapedMovements = [...fresh, ...again];
  return `${fresh.length} new row(s)${again.length > 0 ? `, ${again.length} of earlier days asked for again` : ""}${unopened > 0 ? `, ${unopened} staged unopened (detail not read)` : ""}`;
}

/** Rows from the most recent {@link openMovements}, for the runner to persist. */
let lastScrapedMovements: RacionalMovementRow[] = [];

export function takeScrapedMovements(): RacionalMovementRow[] {
  return lastScrapedMovements;
}

const HOLDINGS_WAIT_MS = 45_000;

/**
 * What Racional states the account holds: opening «Inicio» from the app's menu makes the home ask
 * the server for the dollar cash and the positions (`holdingsRead.ts`); both answers are taken from
 * the network. The home the sign-in lands on was rendered on the server and asked nothing, so a
 * crawl still on it goes to «Movimientos» first, then back to «Inicio» — both inside the app.
 */
export async function openHoldings(page: Page, recorder: Recorder): Promise<string> {
  logStep("racional — holdings");
  lastHoldingsRead = null;
  if (new URL(page.url()).pathname.replace(/\/$/, "").endsWith("/home")) {
    await page.locator(SELECTOR.movementsLink).first().click();
    await page.waitForURL((u) => u.pathname.startsWith("/movements"), { timeout: 30_000 });
  }
  let cash: RacionalHoldingsRead["cash"] | null = null;
  const holdings = await awaitResultDuring(
    page,
    async () => {
      // As `awaitResultDuring`: an answer that is the cash's but unreadable is the error, not a timeout.
      let unreadable: unknown = null;
      const cashArrives = page.waitForResponse(
        async (response) => {
          const result = await serverFnResultOf(response).catch(() => null);
          if (result == null || !isRacionalCashResult(result) || cash != null || unreadable != null) return false;
          try {
            cash = racionalCashBalance(result);
          } catch (err) {
            unreadable = err;
          }
          return true;
        },
        { timeout: HOLDINGS_WAIT_MS },
      );
      cashArrives.catch(() => undefined);
      await page.locator(SELECTOR.homeLink).first().click();
      try {
        await cashArrives;
      } catch {
        throw new Error(`racional: the cash answer never arrived within ${HOLDINGS_WAIT_MS / 1000}s`);
      }
      if (unreadable != null) throw unreadable;
    },
    (r) => (isRacionalPositionsResult(r) ? racionalHoldings(r) : null),
    HOLDINGS_WAIT_MS,
    "the positions answer",
  );
  if (cash == null) throw new Error("racional: the cash answer never arrived");
  await settle(page, 6_000);
  await recorder.screenshot(page, "home-holdings");
  const read: RacionalHoldingsRead = { cash, holdings };
  lastHoldingsRead = read;
  return `USD ${read.cash.cash.toFixed(2)} cash, ${holdings.length} position(s)`;
}

/** The read from the most recent {@link openHoldings}, for the runner to stage. */
let lastHoldingsRead: RacionalHoldingsRead | null = null;

export function takeHoldingsRead(): RacionalHoldingsRead | null {
  return lastHoldingsRead;
}

/** How long the app takes to send its first search after the box is typed in. */
const CATALOG_FIRST_SEARCH_WAIT_MS = 30_000;
/** Searches in flight during the walk. */
const CATALOG_CONCURRENCY = 4;

/**
 * Runs in Racional's page: the app's own search call (`window.__nwCatalogCall`) sent again with
 * another query, handing back only the status and the text, never the URL (it carries the token).
 *
 * No function in here may have a name (`const f = () => …`): tsx wraps those in a `__name` helper
 * the page does not have, and the call dies with a ReferenceError before any request.
 */
export async function replaySearchInPage([query, offset, limit, type]: readonly [string, number, number, number]): Promise<{ status: number; text: string }> {
  const call = (window as unknown as { __nwCatalogCall: { url: string; headers: Record<string, string> } }).__nwCatalogCall;
  const url = new URL(call.url);
  // json-ok: runs in the page on the app's own payload, walked by shape below (no schema reaches the page)
  const payload = JSON.parse(url.searchParams.get("payload") ?? "null") as unknown;
  // The seroval object holding the query: `p.k` its field names, `p.v` their nodes, in one order.
  let fields: { k: unknown[]; v: Array<{ s?: unknown }> } | null = null;
  const pending: unknown[] = [payload];
  while (fields == null && pending.length > 0) {
    const x = pending.pop();
    if (x == null || typeof x !== "object") continue;
    const p = (x as { p?: { k?: unknown; v?: unknown } }).p;
    if (Array.isArray(p?.k) && Array.isArray(p.v) && p.k.includes("q")) fields = { k: p.k, v: p.v as Array<{ s?: unknown }> };
    else pending.push(...Object.values(x));
  }
  if (fields == null) return { status: -1, text: "the search call names no query" };
  for (const [key, value] of [["q", query], ["offset", offset], ["limit", limit], ["type", type]] as const) {
    const node = fields.v[fields.k.indexOf(key)];
    if (node == null) return { status: -1, text: `the search call lost its field ${key}` };
    node.s = value;
  }
  url.searchParams.set("payload", JSON.stringify(payload));
  const response = await fetch(url.href, { headers: call.headers });
  return { status: response.status, text: await response.text() };
}

/**
 * Reads the whole catalog through the app's own search (`catalog.ts`). Types into the search box so
 * the app sends one search; the page keeps that call's URL and headers (the session token is in its
 * query string), and the walk asks the page for each query and offset, getting back only the
 * answer's text. Nothing the page holds is returned to the crawl, and the recorder skips every
 * server-function call while the walk runs (they all carry the token). Unverified against the live
 * app until the first supervised run: the search box is found by its role and placeholder.
 */
export async function openCatalog(page: Page, recorder: Recorder): Promise<RacionalCatalogWalk> {
  logStep("racional — catalog");
  await page.evaluate(() => {
    const w = window as unknown as { __nwCatalogCall?: { url: string; headers: Record<string, string> } };
    if ((w as { __nwCatalogHooked?: boolean }).__nwCatalogHooked) return;
    (w as { __nwCatalogHooked?: boolean }).__nwCatalogHooked = true;
    const original = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      try {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (w.__nwCatalogCall == null && url.includes("/_serverFn/") && decodeURIComponent(url).includes('"q"')) {
          const headers: Record<string, string> = {};
          new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => {
            headers[k] = v;
          });
          w.__nwCatalogCall = { url: new URL(url, location.href).href, headers };
        }
      } catch {
        // Observation only: the app's own call goes on whatever happens here.
      }
      return original(input, init);
    };
  });
  recorder.muteUrls((url) => url.includes("/_serverFn/"));
  try {
    const box = page.getByRole("searchbox").or(page.locator(SELECTOR.searchBox)).first();
    await box.click();
    await box.fill("ap");
    await page.waitForFunction(() => (window as unknown as { __nwCatalogCall?: unknown }).__nwCatalogCall != null, undefined, {
      timeout: CATALOG_FIRST_SEARCH_WAIT_MS,
    });
    const search = async (q: string, offset: number): Promise<string> => {
      const answer = await page.evaluate(replaySearchInPage, [q, offset, RACIONAL_SEARCH_PAGE, RACIONAL_SEARCH_TYPE_ALL] as const);
      // Never the URL or the text of a refused answer: both may carry the token.
      if (answer.status === -1) throw new Error(`racional catalog: ${answer.text}`);
      if (answer.status !== 200) throw new Error(`racional catalog: the search answered ${answer.status} for «${q}» at ${offset}`);
      return answer.text;
    };
    const started = Date.now();
    const walk = await walkRacionalCatalog(search, { concurrency: CATALOG_CONCURRENCY });
    log(`racional catalog: ${walk.items.length} assets in ${walk.calls} searches, ${Math.round((Date.now() - started) / 1000)} s`);
    return walk;
  } finally {
    recorder.muteUrls(null);
    await page.keyboard.press("Escape").catch(() => undefined);
  }
}
