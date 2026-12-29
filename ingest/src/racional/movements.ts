import { isChileanNumber, parseChileanNumber } from "nw-tracker-contracts";
import type { BrokerDividend, BrokerMovement } from "nw-tracker-contracts";
import { withSeconds } from "../isoInstant.js";

/**
 * Racional movement rows (as the crawl stages them) → canonical `broker.movements` movements. This
 * module is the decoding half: raw strings in, canonical records out; the server plans them.
 *
 * Since the app's 2026-11 rebuild the crawl takes the rows from the app's own server answers
 * (`appData.ts`, `steps.ts`). A staged row keeps the print and key of the app before it, when the
 * crawl read the rendered list, so stored cursors and reads staged then still decode:
 *   list row  : "Compra SLV" · "US$x.xxx,xx" · "01/07"
 *   detail    : "Recibiste xx,xxxxxxxx acciones de Silver Trust (SLV), a un valor de
 *                US$xx,xx por acción." + "Comisión US$x,xx" + "Orden #<order id>"
 *   identity  : /movements/<uid>_<ISO instant>_1234.56?type=…&status=complete
 *
 * The printed "01/07" carries no year: the row's own instant is the authoritative date.
 */

/** Racional's own taxonomy, from the «Movimientos» filter chips. */
export type RacionalMovementKind =
  | "deposit"
  | "withdrawal"
  | "buy"
  | "sell"
  | "dividend"
  | "interest"
  | "fee"
  | "corporate_action"
  /** A managed portfolio's caja returned to the wallet when the portfolio is liquidated. */
  | "portfolio_cash_withdrawal";

export type RacionalScrapedRow = {
  /** e.g. "Compra SLV", "Depósito", "Dividendo". */
  title: string;
  /** As printed: "US$x.xxx,xx" or "$3.xxx.xxx". */
  amount: string;
  /** Printed day, "dd/mm" — stands in for `occurred_on` in the list key when the year is unknown. */
  day?: string | null;
  /**
   * `YYYY-MM-DD` from the list (the printed day joined to its «Año NNNN» separator). Preferred
   * over the id's timestamp because it exists for every row, including the ones the crawl
   * never opened — Racional's rows carry no href, so an id costs a click.
   */
  occurred_on?: string | null;
  /**
   * `.movement-type` class (`buy`, `contribution`, `dividends`, `withdrawal`) — language-independent.
   * A row still in flight carries the state as a prefix (`pending-withdrawal` while a Retiro's
   * money has not reached the wallet), which the list key strips: the state changes, the row does not.
   */
  kind_class?: string | null;
  /** The row's state as the crawl read it (since 2026-10-21): `pending` from a `pending-` class, else `complete`. */
  status?: "pending" | "complete" | null;
  /** Canonical id from the detail route; only known for rows the crawl opened. */
  movement_id?: string | null;
  /** Raw text of the detail panel, when the fetcher opened it. */
  detail?: string | null;
  /**
   * Set by the crawl (since 2026-09-27) on every row that needs its detail view — a trade, a
   * dividend, a Retiro: `opened` when the detail was read, `unopened` when the row could not be
   * reached (`detail_error` says why). Absent on cash rows and in files staged before the flag
   * existed (reads staged 2026-09-23 → 2026-11-18 carry a dividend's record without it).
   */
  detail_status?: "opened" | "unopened" | null;
  /** Why the crawl could not open the row's detail view. */
  detail_error?: string | null;
  /**
   * The dividend row's own record (`RacionalScrapedDividend`), read from the row's detail answer
   * since the 2026-11 rebuild (`racionalDividendRecord`). Carries what the list row never shows:
   * the paying instrument, and the gross / withholding behind the credited net.
   */
  dividend?: RacionalScrapedDividend | null;
  /**
   * Since the 2026-11 rebuild the crawl reads the app's own data (`appData.ts`) instead of the
   * page: the list row's ISO instant (`created_at`, the occurred_at of every row), its type as
   * the app names it (`api_type`, provenance), a trade's fill and what a Retiro sold, read from
   * the detail answer. Rows staged before carry `detail` text instead, parsed as it always was.
   */
  created_at?: string | null;
  api_type?: string | null;
  fill?: RacionalDetailFields | null;
  /** A Retiro's detail as read: the liquidation, or null for cash sent to a bank. */
  liquidation?: RacionalLiquidationDetail | null;
  /** Below the crawl cursor, listed again with its whole day for a row an earlier read lacks (`rowsAskedAgain`): never the cursor's row. */
  asked_again?: true;
};

/**
 * A dividend row's own record, normalized: gross, the US withholding and the net the wallet
 * received (the list row prints the net). Rows staged from 2026-09-23 to 2026-11-18 took it from
 * Racional's dividends API; since the 2026-11 rebuild it comes from the row's detail answer.
 */
export type RacionalScrapedDividend = BrokerDividend;

/**
 * `.movement-type` class → kind. Verified live for these three; anything else falls back to the
 * printed label, which then throws if it is also unknown.
 */
const KIND_BY_CLASS: Record<string, RacionalMovementKind> = {
  buy: "buy",
  sell: "sell",
  contribution: "deposit",
  dividends: "dividend",
  withdrawal: "withdrawal",
  commissions: "fee",
  // The rebuilt app lists a split as «División de acciones <ticker>» (`corporate_action_split`).
  corporate_action: "corporate_action",
};

/** The `pending-` state prefix a `.movement-type` class carries while the row is in flight. */
const RE_PENDING_CLASS = /^pending-/i;

/**
 * A row's `.movement-type` class without its state: `pending-withdrawal` → `withdrawal`. A
 * portfolio liquidation lists as `pending-withdrawal` the night it is requested and reads
 * `withdrawal` once the money lands two days later — the same row, so the key and the kind must
 * read the same both nights.
 */
export function racionalRowKindClass(kindClass: string | null | undefined): string | null {
  const cls = String(kindClass ?? "").trim().toLowerCase().replace(RE_PENDING_CLASS, "");
  return cls || null;
}

/** A decoded row: the canonical movement the server receives. */
export type RacionalMovement = BrokerMovement;

const KIND_BY_PREFIX: [RegExp, RacionalMovementKind][] = [
  [/^dep[óo]sito/i, "deposit"],
  [/^retiro/i, "withdrawal"],
  [/^compra\b/i, "buy"],
  [/^venta\b/i, "sell"],
  [/^dividendo/i, "dividend"],
  [/^inter[ée]s|^intereses/i, "interest"],
  [/^comisi[óo]n/i, "fee"],
  [/^evento\s+corporativo/i, "corporate_action"],
  [/^divisi[óo]n\s+de\s+acciones/i, "corporate_action"],
];

export function racionalMovementKind(title: string): RacionalMovementKind {
  const t = String(title ?? "").trim();
  for (const [re, kind] of KIND_BY_PREFIX) {
    if (re.test(t)) return kind;
  }
  throw new Error(
    `Unmapped Racional movement kind "${title}" — extend KIND_BY_PREFIX rather than guessing ` +
      `(an unknown kind has an unknown cash direction)`
  );
}

/** "Compra SLV" → "SLV". Cash movements carry no symbol. */
export function racionalMovementTicker(title: string): string | null {
  const m = /^(?:compra|venta)\s+(.+)$/i.exec(String(title ?? "").trim());
  const symbol = m?.[1]?.trim();
  return symbol ? symbol.toUpperCase() : null;
}

/**
 * "US$x.xxx,xx" → { usd, 1234.56 }; "$3.xxx.xxx" → { clp, 3000000 }.
 *
 * Chilean formatting: dots group thousands, the comma is the decimal separator. A bare `$` is
 * CLP and `US$` is dollars — mixing them up is a ~900× error, so the prefix is required rather
 * than inferred from magnitude.
 */
export function parseRacionalAmount(raw: string): { amount: number; currency: "clp" | "usd" } { // convention-ok: Racional lists amounts in pesos or dollars only
  const text = String(raw ?? "").trim();
  const m = /^(US\$|\$)\s*(-?[\d.]+(?:,\d+)?)$/i.exec(text);
  if (!m) throw new Error(`Unexpected Racional amount "${raw}" (want "$1.234" or "US$1.234,56")`);
  const currency = /^US\$/i.test(m[1]!) ? "usd" : "clp";
  if (!isChileanNumber(m[2]!)) throw new Error(`Unparseable Racional amount "${raw}"`);
  const numeric = parseChileanNumber(m[2]!);
  return { amount: numeric, currency };
}

/**
 * The ISO timestamp inside a movement id. Two shapes exist, both verified live:
 *   trade    `<uid>_<YYYY-MM-DD>T<hh:mm:ss.sss>Z_1234.56`            (route /movements/…)
 *   dividend `div_NF.<uuid>_<symbol>_<YYYY-MM-DD>T<hh:mm:ss.sss>Z`        (route /movements/passive/…)
 * so the timestamp is followed by an underscore in one and ends the id in the other.
 */
export function racionalMovementTimestamp(movementId: string): string {
  const m = /_(\d{4}-\d{2}-\d{2}T[\d:.]+Z)(?:_|$)/.exec(String(movementId ?? ""));
  if (!m) {
    throw new Error(
      `Racional movement id "${movementId}" has no ISO timestamp — the detail route shape changed`
    );
  }
  return m[1]!;
}

/**
 * Paying instrument for a dividend, taken from its id (`…_VEA_<ISO>`).
 *
 * The list row is only ever "Dividendo", so without this the instrument would have to come
 * from the detail view — the id carries it, which saves a navigation per dividend and removes
 * any chance of attributing a payout to the wrong holding.
 */
export function racionalDividendTickerFromId(movementId: string): string | null {
  const m = /_([A-Z][A-Z0-9.]{0,9})_\d{4}-\d{2}-\d{2}T/.exec(String(movementId ?? ""));
  return m ? m[1]!.toUpperCase() : null;
}

const RE_DETAIL_UNITS =
  /Recibiste\s+([\d.,]+)\s+acciones\s+de\s+.+?\((\w[\w.]*)\)\s*,\s*a un valor de\s+US\$([\d.,]+)\s+por acci[óo]n/i;
const RE_DETAIL_ORDER_ID = /Orden[\s|]+#([A-Z0-9]+)/i;
// Label and value are separate DOM nodes, so what sits between them is a newline in raw
// innerText and a pipe once flattened — accept either rather than depending on the caller.
const RE_DETAIL_COMMISSION = /Comisi[óo]n[\s|]+US\$([\d.,]+)/i;

/** Chilean decimal string → plain decimal string (no float round-trip for 8-decimal units). */
function chileanDecimalString(raw: string): string {
  return String(raw ?? "").replace(/\./g, "").replace(",", ".");
}

export type RacionalDetailFields = {
  units: string | null;
  price: number | null;
  commission: number | null;
  order_id: string | null;
  detail_ticker: string | null;
};

export function parseRacionalDetail(detail: string | null | undefined): RacionalDetailFields {
  const text = String(detail ?? "");
  const units = RE_DETAIL_UNITS.exec(text);
  const commission = RE_DETAIL_COMMISSION.exec(text);
  const order = RE_DETAIL_ORDER_ID.exec(text);
  return {
    units: units ? chileanDecimalString(units[1]!) : null,
    price: units ? Number(chileanDecimalString(units[3]!)) : null,
    commission: commission ? Number(chileanDecimalString(commission[1]!)) : null,
    order_id: order ? order[1]! : null,
    detail_ticker: units ? units[2]!.toUpperCase() : null,
  };
}

/**
 * The row's identity as the crawl sees it in the rendered list, before any detail route is
 * known: `<YYYY-MM-DD or dd/mm>|<movement-type class or title>|<printed amount>`, e.g.
 * `2097-09-22|buy|US$xxx,xx`. The crawl cursor (`crawlCursor.ts`) holds the key of the first row
 * of the newest read the server applied, and the crawl stops at the rendered row with the same
 * key (steps.ts calls this function). Until 2026-09-27 the crawl compared this key with
 * a route id, which never matched — every crawl walked the whole rendered window as «new».
 */
export function racionalListRowKey(row: RacionalScrapedRow): string {
  requireStagedRow(row);
  if ((row.occurred_on ?? row.day) == null) {
    throw new Error(`Racional row "${row.title}" (${row.amount}) has no list identity — neither occurred_on nor day`);
  }
  // The class without its `pending-` state: a Retiro keyed `pending-withdrawal` the night it was
  // requested is the same row as the `withdrawal` it reads once paid.
  return `${row.occurred_on ?? row.day}|${racionalRowKindClass(row.kind_class) ?? row.title}|${row.amount}`;
}

/**
 * A stored list key in the form {@link racionalListRowKey} builds today. A crawl cursor written
 * while keys still carried the state holds e.g. `2097-03-12|pending-withdrawal|$1.234.567`;
 * compared normalized, it is reached when the row reads `withdrawal` — a cursor the crawl cannot find
 * re-stages the whole rendered window, which the importer dedupes but which should never be by accident.
 */
export function normalizeRacionalListRowKey(key: string): string {
  return String(key ?? "").replace(/^([^|]*)\|pending-/i, "$1|");
}

const RE_ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A staged row is a JSON object before any field is read from it. */
function requireStagedRow(row: unknown): void {
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    throw new Error(`Racional staged row is not an object: ${JSON.stringify(row)}`);
  }
}

/** A staged liquidation as the crawl writes it: finite pesos, a share count and a real sale day, or it throws. */
function requireLiquidation(liquidation: unknown, title: string): RacionalLiquidationDetail {
  const bad = (what: string): never => {
    throw new Error(`Racional liquidation "${title}": ${what} — ${JSON.stringify(liquidation)}`);
  };
  if (typeof liquidation !== "object" || liquidation === null || Array.isArray(liquidation)) return bad("not an object");
  const { positions, caja_amount: caja, sale_day: saleDay } = liquidation as Record<string, unknown>;
  if (!Array.isArray(positions)) return bad("positions is not a list");
  if (typeof caja !== "number" || !Number.isFinite(caja)) return bad("caja_amount is not a finite number");
  if (saleDay != null && !(typeof saleDay === "string" && RE_ISO_DAY.test(saleDay))) return bad("sale_day is not a YYYY-MM-DD day");
  for (const p of positions) {
    if (typeof p !== "object" || p === null) return bad("a position is not an object");
    const { ticker, price, amount, units } = p as Record<string, unknown>;
    if (typeof ticker !== "string" || !ticker) return bad("a position has no ticker");
    if (typeof price !== "number" || !Number.isFinite(price)) return bad(`${ticker} price is not a finite number`);
    if (typeof amount !== "number" || !Number.isFinite(amount)) return bad(`${ticker} amount is not a finite number`);
    if (typeof units !== "string" || !units.trim() || !Number.isFinite(Number(units))) return bad(`${ticker} units is not a decimal string`);
  }
  return liquidation as RacionalLiquidationDetail;
}

/** A staged trade fill as the crawl writes it: a share count string, and prices that are finite numbers or absent. */
function requireFill(fill: unknown, title: string): RacionalDetailFields {
  const bad = (what: string): never => {
    throw new Error(`Racional row "${title}": fill ${what} — ${JSON.stringify(fill)}`);
  };
  if (typeof fill !== "object" || Array.isArray(fill) || fill === null) return bad("is not an object");
  const { units, price, commission } = fill as Record<string, unknown>;
  if (units != null && typeof units !== "string") bad("units is not a string");
  for (const [name, v] of [["price", price], ["commission", commission]] as const) {
    if (v != null && !(typeof v === "number" && Number.isFinite(v))) bad(`${name} is not a finite number`);
  }
  return fill as RacionalDetailFields;
}

/** Whether the crawl read the row's detail: text (before the rebuild) or the app's detail answer. */
function detailRead(row: RacionalScrapedRow): boolean {
  return Boolean(row.detail) || (row.detail_status === "opened" && (row.fill != null || row.liquidation !== undefined || row.dividend != null));
}

/** What keeps a movement from being written as it stands (see `RacionalMovement.incomplete`). */
function incompleteReason(
  kind: RacionalMovementKind,
  row: RacionalScrapedRow,
  detail: RacionalDetailFields,
  ticker: string | null
): string | null {
  const unopened =
    row.detail_status === "unopened"
      ? `the crawl could not open its detail view (${row.detail_error ?? "no reason recorded"})`
      : null;
  if (kind === "buy" || kind === "sell") {
    const unknown = [!detail.units ? "share count" : null, !ticker ? "instrument" : null].filter(
      (s): s is string => s != null
    );
    if (unknown.length === 0) return null;
    const why = unopened ?? (detailRead(row) ? "its detail view printed no fill" : "the crawl never opened its detail view");
    return `${unknown.join(" and ")} unknown — ${why}`;
  }
  if (kind === "dividend" && !ticker) {
    return `paying instrument unknown — ${unopened ?? (detailRead(row) ? "its dividend record names none" : "the crawl never opened its detail view")}`;
  }
  // A «Retiro» is either cash sent to a bank or a portfolio liquidated into the wallet, and only
  // its detail view says which (since 2026-10-21 the crawl opens it): without one the row cannot
  // be set aside as a bank withdrawal, which is how a portfolio liquidation was once lost.
  if (kind === "withdrawal" && !detailRead(row)) {
    return `whether it liquidated a portfolio or paid a bank account unknown — ${
      unopened ?? "the crawl never opened its detail view"
    }`;
  }
  return null;
}

/**
 * Every movement a row describes. A trade without units is never WRITTEN: importing a buy with no
 * share count would move cash and silently leave the position short. It is not rejected here
 * either: the crawl lists every row it saw, opened or not, and a trade the ledger already holds
 * (the mail path books Racional buys with their units before the nightly crawl) needs nothing from
 * its detail view. So the gap is recorded as `incomplete` and the importer decides — already in the
 * ledger → nothing to do, would be written → the file fails. Throwing here (until 2026-09-27) let
 * one unopened row fail every staged file behind it, night after night.
 *
 * One movement for most rows; for a «Retiro» that liquidated a managed
 * portfolio (its detail view prints «Montos vendidos»), one `sell` per position sold plus the
 * caja's pesos as a `portfolio_cash_withdrawal` — the mirror of how the portfolio was bought
 * (a `stock_buy` into the ETF plus a transfer into the caja). A Retiro whose detail names no sold
 * amounts stays the cash withdrawal it always was.
 */
export function racionalRowToMovements(row: RacionalScrapedRow): RacionalMovement[] {
  requireStagedRow(row);
  const single = decodeRacionalRow(row);
  if (single.kind !== "withdrawal") return [single];
  const staged = row.liquidation !== undefined ? row.liquidation : parseRacionalLiquidationDetail(row.detail);
  if (staged === null) return [single];
  const liquidation = requireLiquidation(staged, row.title);
  if (single.currency !== "clp") { // convention-ok: Racional's managed portfolios are peso portfolios
    throw new Error(`Racional liquidation "${row.title}" (${row.amount}) is listed in ${single.currency} — only CLP portfolios are mapped`);
  }
  const day = liquidation.sale_day ?? single.occurred_on;
  const occurredAt = day === single.occurred_on ? single.occurred_at : `${day}T00:00:00.000Z`;
  const sells: RacionalMovement[] = liquidation.positions.map((p) => ({
    ...single,
    movement_id: `${single.movement_id}#sell:${p.ticker}`,
    kind: "sell",
    ticker: p.ticker,
    occurred_on: day,
    occurred_at: occurredAt,
    amount: p.amount,
    units: p.units,
    price: p.price,
    title: `${single.title} · venta ${p.ticker}`,
    incomplete: null,
  }));
  // A portfolio whose caja held nothing prints no «Además, se retiraron…» line: nothing to move.
  const caja: RacionalMovement[] =
    liquidation.caja_amount > 0
      ? [
          {
            ...single,
            movement_id: `${single.movement_id}#caja`,
            kind: "portfolio_cash_withdrawal",
            ticker: null,
            occurred_on: day,
            occurred_at: occurredAt,
            amount: liquidation.caja_amount,
            title: `${single.title} · caja`,
            incomplete: null,
          },
        ]
      : [];
  return [...sells, ...caja];
}

/** One position the liquidation detail prints under «Montos vendidos». */
export type RacionalLiquidationPosition = {
  ticker: string;
  /** Pesos per share, as printed. */
  price: number;
  /** Pesos the sale brought, as printed. */
  amount: number;
  /** Shares sold, as a decimal string. */
  units: string;
};

export type RacionalLiquidationDetail = {
  positions: RacionalLiquidationPosition[];
  /** «Además, se retiraron $X de lo que tenías de caja» — 0 when the line is absent. */
  caja_amount: number;
  /** The day the sale step of the detail's timeline prints, or null when it prints none. */
  sale_day: string | null;
};

const RE_SOLD_SECTION = /Montos\s+vendidos/i;
// Name, ticker, price, pesos, share count — each in its own node, so separated by newlines in
// raw innerText and by pipes once flattened; the ticker is the last bare symbol before the price.
const RE_SOLD_POSITION =
  /\b([A-Z][A-Z0-9.]{1,9})[\s|,·…]*\$\s*([\d.]+(?:,\d+)?)[\s|,·…]*\$\s*([\d.]+(?:,\d+)?)[\s|,·…]*([\d.]+(?:,\d+)?)\s+acciones?\b/g;
const RE_CAJA_LINE = /se\s+retir(?:aron|ó)\s+\$\s*([\d.]+(?:,\d+)?)\s+de\s+lo\s+que\s+ten[íi]as\s+(?:de|en)\s+caja/i;
// The timeline step that sold the positions («Venta de activos | Completada | 20/10/26 15:31»):
// the first dd/mm/yy within reach of a label naming the sale.
const RE_SALE_STEP = /\b(?:venta|vendid[oa]s?)\b[\s\S]{0,80}?\b(\d{2})\/(\d{2})\/(\d{2})\b/i;

/**
 * The liquidation a Retiro's detail view describes, or null when it describes a plain cash
 * withdrawal (no «Montos vendidos» section). A section with no readable position throws: the
 * layout changed, and the row must not quietly become a bank withdrawal again.
 */
export function parseRacionalLiquidationDetail(detail: string | null | undefined): RacionalLiquidationDetail | null {
  const text = String(detail ?? "");
  const section = RE_SOLD_SECTION.exec(text);
  if (!section) return null;
  const sold = text.slice(section.index + section[0].length);
  const positions: RacionalLiquidationPosition[] = [];
  for (const m of sold.matchAll(RE_SOLD_POSITION)) {
    const ticker = m[1]!.toUpperCase();
    if (positions.some((p) => p.ticker === ticker)) {
      throw new Error(`Racional liquidation detail lists ${ticker} twice under «Montos vendidos»`);
    }
    positions.push({
      ticker,
      price: Number(chileanDecimalString(m[2]!)),
      amount: Number(chileanDecimalString(m[3]!)),
      units: chileanDecimalString(m[4]!),
    });
  }
  if (positions.length === 0) {
    throw new Error("Racional liquidation detail has a «Montos vendidos» section but no readable position (ticker, $price, $pesos, N acciones) — the layout changed");
  }
  for (const p of positions) {
    if (!(p.price > 0) || !(p.amount > 0) || !(Number(p.units) > 0)) {
      throw new Error(`Racional liquidation detail: ${p.ticker} sold at $${p.price} for $${p.amount}, ${p.units} shares — not a sale`);
    }
  }
  const caja = RE_CAJA_LINE.exec(text);
  const cajaAmount = caja ? Number(chileanDecimalString(caja[1]!)) : 0;
  if (!Number.isFinite(cajaAmount) || cajaAmount < 0) {
    throw new Error(`Racional liquidation detail: unreadable caja amount "${caja?.[1]}"`);
  }
  const step = RE_SALE_STEP.exec(text.slice(0, section.index));
  const saleDay = step ? `20${step[3]}-${step[2]}-${step[1]}` : null;
  return { positions, caja_amount: cajaAmount, sale_day: saleDay };
}

function decodeRacionalRow(row: RacionalScrapedRow): RacionalMovement {
  const dividend = row.dividend ?? null;
  const movementId = String(row.movement_id ?? dividend?.id ?? "").trim();
  if (row.occurred_on != null && typeof row.occurred_on !== "string") {
    throw new Error(`Racional row "${row.title}": occurred_on ${JSON.stringify(row.occurred_on)} is not a YYYY-MM-DD day`);
  }
  const listDate = (row.occurred_on ?? "").trim();
  if (listDate && !RE_ISO_DAY.test(listDate)) {
    throw new Error(`Racional row "${row.title}": occurred_on "${listDate}" is not a YYYY-MM-DD day`);
  }
  if (!movementId && !listDate) {
    throw new Error(`Racional row "${row.title}" has neither a date nor a movement id`);
  }
  if (row.detail_status === "unopened" && (row.detail || row.fill || row.liquidation)) {
    throw new Error(`Racional row "${row.title}" (${row.amount}) is flagged unopened but carries a detail text — the crawl output is inconsistent`);
  }
  const kindClass = racionalRowKindClass(row.kind_class) ?? "";
  const kind = KIND_BY_CLASS[kindClass] ?? racionalMovementKind(row.title);
  const { amount, currency } = parseRacionalAmount(row.amount);
  if (dividend && kind !== "dividend") {
    throw new Error(`Racional row "${row.title}" carries a dividend record but is a ${kind}`);
  }
  if (dividend && (currency !== "usd" || Math.abs(dividend.net - amount) > 0.005)) { // convention-ok: Racional pays dividends on its dollar wallet only
    throw new Error(
      `Racional dividend row "${row.title}" prints ${amount} ${currency} but its dividend record ${dividend.id} ` +
        `credited ${dividend.net} usd — the record is not this row's`
    );
  }
  if (dividend && typeof dividend.execution_date !== "string") {
    throw new Error(`Racional dividend row "${row.title}": its dividend record ${dividend.id} has no credit instant`);
  }
  // The app's own instant when the crawl read it (every row since the rebuild); before, the list
  // date covered every row and the id's timestamp added the time for rows that had one.
  const createdAt = String(row.created_at ?? "").trim();
  if (createdAt && !listDate) {
    throw new Error(`Racional row "${row.title}" carries an instant but no list day — the crawl output is inconsistent`);
  }
  const occurredAt = withSeconds(createdAt || (movementId ? racionalMovementTimestamp(movementId) : `${listDate}T00:00:00.000Z`));
  // The day is the one the app prints (Chile), not the instant's UTC date.
  const occurredOn = createdAt ? listDate : occurredAt.slice(0, 10);
  const detail = row.fill != null ? requireFill(row.fill, row.title) : parseRacionalDetail(row.detail);
  const ticker =
    racionalMovementTicker(row.title) ??
    detail.detail_ticker ??
    (kind === "dividend" ? dividend?.asset_id ?? racionalDividendTickerFromId(movementId) : null);

  if (detail.detail_ticker && ticker && detail.detail_ticker !== ticker) {
    throw new Error(
      `Racional movement "${row.title}" ticker mismatch: list says ${ticker}, detail says ${detail.detail_ticker}`
    );
  }

  return {
    // Rows the crawl never opened have no canonical id; a synthetic identity stands in. It is
    // provenance only — the crawl watermark is the list key (`racionalListRowKey`).
    movement_id: movementId || `${occurredAt.slice(0, 10)}|${kind}|${amount}`,
    kind,
    ticker,
    occurred_on: occurredOn,
    occurred_at: occurredAt,
    amount,
    currency,
    units: detail.units,
    price: detail.price,
    commission: detail.commission,
    order_id: detail.order_id,
    title: String(row.title ?? "").trim(),
    dividend: dividend && { ...dividend, execution_date: withSeconds(dividend.execution_date) },
    incomplete: incompleteReason(kind, row, detail, ticker),
  };
}
