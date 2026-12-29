import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import {
  foldAccents,
  monthFromSpanishName,
  parseChileanNumber,
  parseUsNumber,
  type BrokerNotification,
  type UnclassifiedBrokerMail,
  type GoalAllocation,
  type PortfolioPurchase,
  UNCLASSIFIED_SNIPPET_MAX,
} from "nw-tracker-contracts";

import { chileWallClockIso, decimalString, goalNameFromPrinted, yearlessSpanishDate, ymdOf } from "./mailFields.js";
import { announcedDeposit, fundInvestment, goalMove, paidRetiro } from "./fintualFundMail.js";

/**
 * Broker notification e-mails → typed events, and those events → the server's
 * `broker.notifications` payload.
 *
 * Fintual and Racional both e-mail a notification for every real movement, and those e-mails
 * carry MORE than the app UIs expose: Fintual's subject lines contain the amount and the exact
 * share count, and Racional's contain the CLP→USD wallet conversion that its movements list
 * never shows. Reading them is also far cheaper than driving a browser — no login, no 2FA, no
 * reputation cost — which is why e-mail is the change detector and the Racional scrape only
 * runs when a new transaction e-mail says there is something to fetch.
 *
 * Everything here is parsed from the SUBJECT plus the staged text of the body (`snippet`).
 *
 * Patterns below were read off real messages (2018-03 … 2026-12). Every mail ends as one of three:
 * a money template (a notification for the server), a known template that moves no money
 * (`notice`, `order_placed`, `statement`, `certificate`: listed below, so nothing lands there by
 * default; such a mail is done, with no condition), or `other` — no template reads it. An `other`
 * mail is never mistaken for a movement, and never filed silently either: it is sent as
 * `unclassified`, counted by subject pattern on the server (`brokerMailUnclassified.ts`) and listed
 * in the broker's one notice (`brokerMailReview.ts`) until a template reads it; one whose subject
 * names money or a trade (`subjectNamesMoney`) is marked there.
 *
 * What the mail says is read here; what it means for the ledger (is it bookable, does the
 * Racional browser need to open) is the server's call — it holds the ledger and the crawl state.
 */

export type BrokerName = "fintual" | "racional";

export type BrokerEmailKind =
  | "dividend"
  | "buy"
  | "sell"
  | "order_placed"
  | "deposit"
  | "withdrawal_requested"
  | "withdrawal_cancelled"
  | "withdrawal_paid"
  | "cash_returned"
  | "wallet_funded"
  | "portfolio_buy"
  | "stock_split"
  // Fintual's fund goals (`fintualFundMail.ts`): cuotas bought, pesos moved between goals, a deposit only announced.
  | "goal_investment"
  | "goal_transfer"
  | "deposit_announced"
  | "statement"
  | "certificate"
  // A known template that moves no money (a login code, a prospectus, marketing, a monthly summary).
  | "notice"
  | "other";

export type BrokerEmailInput = {
  /** IMAP Message-ID of the staged mail; carried onto the event as synthesis provenance. */
  message_id?: string | null;
  sender: string;
  subject: string;
  /** Gmail's short preview; carries Racional's units/price line. */
  snippet?: string | null;
  /** RFC date of the message. */
  date: string;
};

export type BrokerEmailEvent = {
  broker: BrokerName | null;
  kind: BrokerEmailKind;
  /** True for kinds that represent money actually moving. */
  is_transaction: boolean;
  /**
   * Whether the e-mail carries everything needed to build the movement.
   *
   * Not every notification does. Racional's dividend mail only says «acabas de ganar dividendos
   * por tu inversión en VEA» — instrument but no amount — so it is a NUDGE: proof something
   * happened, and the reason to open the browser. A complete e-mail (Fintual's dividend and
   * reinvestment, Racional's purchase confirmations) needs no fetch at all.
   */
  is_complete: boolean;
  ticker: string | null;
  /** The company or fund a Fintual trade names («… acciones de <fund name>»), with no ticker; a dividend prints both. */
  fund_name: string | null;
  /** The goal a Fintual retiro was paid from («Pagamos tu retiro de 🏦 Reserva» → «Reserva»). */
  goal_name: string | null;
  /** The amount the broker actually moved. Null when the mail states only a gross figure. */
  amount: number | null;
  /**
   * The amount as the mail STATES it when that figure is gross of a withholding the broker
   * never credits — informational, never bookable. Racional's «Recibiste USD $<amount> en dividendos
   * de <ticker>» is the gross dividend; the wallet receives it less the 15% US withholding, and
   * the mail body carries no amount at all. So the event stays a nudge for the crawl, whose API prints gross, tax and net.
   */
  gross_amount: number | null;
  currency: "clp" | "usd" | null; // convention-ok: Fintual and Racional mails state pesos or dollars only
  /** Decimal string — share counts run to 9 decimals and must not touch a float. */
  units: string | null;
  /** A split's share count after it (`units` is the count before), as a decimal string. */
  units_after: string | null;
  price: number | null;
  /**
   * CLP leg of a USD event, when the mail states it — Racional's «Agregaste USD … a tu
   * Billetera» body prints the pesos the dollars were bought with («con tu depósito de $X»).
   */
  clp_amount: number | null;
  /**
   * Where a Fintual retiro's pesos went, as the mail says: «Se pagó a tu cuenta de banco» (the
   * bank) or «quedaron disponibles para invertir en Fintual» (the Fintual balance, kept there up
   * to 7 days before Fintual wires it back). Null when the mail says neither.
   */
  paid_to: "bank" | "fintual" | null;
  /** The account number a requested withdrawal is to be wired to («Cuenta 1234509876 del Banco …»). */
  destination_account: string | null;
  /** The day the broker says it will pay a requested withdrawal (`YYYY-MM-DD`). */
  due_on: string | null;
  /**
   * The minute a withdrawal was requested, as the request (or its cancellation) prints it: Chile
   * wall clock with its offset (`2026-08-12T10:15:00-04:00`).
   */
  requested_at: string | null;
  /** Until when a requested withdrawal can be cancelled («Puedes cancelarlo … antes del …»), same form. */
  cancel_until: string | null;
  /** False when the request says the paid amount may still vary («El monto final podría variar»). */
  amount_final: boolean | null;
  /** The order number a cancellation prints («Número de Orden: …»). */
  order_number: string | null;
  /** The APV régimen printed with `goal_name`. */
  goal_apv_regime: "a" | "b" | null;
  /** The goal «Movimos $ X a <goal>» moved the pesos to. */
  to_goal_name: string | null;
  /** What an investment mail bought, one line per goal and fund. */
  allocations: GoalAllocation[] | null;
  funded_from: "deposit" | "broker_balance" | "state_bonus" | null;
  /** The day the mail says it happened, and the minute when it prints one. */
  executed_on: string | null;
  executed_at: string | null;
  /** What a portfolio's purchase put in each fund and in its caja. */
  portfolio: PortfolioPurchase | null;
  occurred_at: string;
  subject: string;
  /** IMAP Message-ID of the source mail (null for hand-built inputs). */
  message_id: string | null;
};

/**
 * Fields each kind needs before it can be turned into a ledger movement — for the local report
 * only; the server applies its own rule to what it receives.
 */
const REQUIRED_FIELDS: Partial<Record<BrokerEmailKind, (keyof BrokerEmailEvent)[]>> = {
  withdrawal_cancelled: ["goal_name", "amount", "currency", "requested_at"],
  dividend: ["ticker", "amount"],
  buy: ["amount", "units"],
  sell: ["amount", "units"],
  wallet_funded: ["amount"],
  deposit: ["amount"],
  portfolio_buy: ["amount"],
  withdrawal_paid: ["amount"],
  cash_returned: ["amount"],
  withdrawal_requested: ["amount", "gross_amount", "destination_account", "due_on"],
  stock_split: ["ticker", "units", "units_after"],
  goal_investment: ["amount", "allocations", "funded_from"],
  goal_transfer: ["amount", "goal_name", "to_goal_name", "units"],
  deposit_announced: ["amount"],
};

/**
 * A peso retiro request (Fintual's «Pediste retirar …») states no gross figure but a goal, a fund,
 * the request minute, the expected day and where the money goes; a dollar one is the wire request.
 */
const PESO_REQUEST_FIELDS: (keyof BrokerEmailEvent)[] = [
  "amount",
  "goal_name",
  "fund_name",
  "requested_at",
  "due_on",
  "cancel_until",
  "amount_final",
  "paid_to",
];

function requiredFields(event: BrokerEmailEvent): (keyof BrokerEmailEvent)[] | undefined {
  if (event.kind === "withdrawal_requested" && event.currency === "clp") { // convention-ok: Fintual's peso retiro mail, a source-native layout
    return event.paid_to === "bank" ? [...PESO_REQUEST_FIELDS, "destination_account"] : PESO_REQUEST_FIELDS;
  }
  return REQUIRED_FIELDS[event.kind];
}

function isComplete(event: BrokerEmailEvent): boolean {
  if (!event.is_transaction) return false;
  const required = requiredFields(event);
  if (!required) return false;
  return required.every((f) => event[f] != null && event[f] !== "");
}

const FINTUAL_SENDERS = ["hola@fintual.com", "notificaciones@acciones.fintual.com"];
const RACIONAL_SENDERS = ["racional@racional.cl", "notificaciones@notificaciones.racional.cl"];

export function brokerFromSender(sender: string): BrokerName | null {
  const s = String(sender ?? "").toLowerCase();
  if (FINTUAL_SENDERS.some((f) => s.includes(f))) return "fintual";
  if (RACIONAL_SENDERS.some((r) => s.includes(r))) return "racional";
  // Newsletters (fintualist.com, racionalteam@) are deliberately NOT brokers: they are
  // marketing and must never trigger a fetch.
  return null;
}

// Subject amounts are Chilean numbers (`parseChileanNumber`); Racional's message BODY prints US
// format in the same e-mail ("Precio promedio US$12.34"), where a dot is the decimal — reading it
// as Chilean would turn 12,34 into 1.234. Hence `parseUsNumber` there, never one clever parser.

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A Fintual dollar amount: comma decimal, the thousands grouped by a dot, a comma or nothing —
 * the same mail has printed «US $1234,56» and «US $1,234,56».
 */
export function parseFintualDollars(raw: string): number {
  const m = /^(\d{1,3}(?:[.,]\d{3})+|\d+),(\d{2})$/.exec(String(raw ?? "").trim());
  if (!m) throw new Error(`Unparseable Fintual dollar amount "${raw}"`);
  return Number(`${m[1]!.replace(/[.,]/g, "")}.${m[2]}`);
}

/**
 * What Racional's portfolio purchase bought, from the body: «El detalle de la inversión en tu Portafolio <name>
 * … <TICKER> $<pesos> … Caja $<pesos> *Total* *$<pesos>*». It prints no share count. Null when the staged text lacks
 * the list or the list does not add up to the purchase: the server then asks for the purchase by hand, and the
 * other mails are imported.
 */
function portfolioPurchaseLines(snippet: string, total: number): PortfolioPurchase | null {
  const list = /El detalle de la inversi[óo]n en tu Portafolio(.*?)\*?Total\*?\s*\*?\s*\$\s*([\d.]+)/is.exec(snippet);
  if (!list) return null;
  const positions: PortfolioPurchase["positions"] = [];
  let cash = 0;
  for (const m of list[1]!.matchAll(/(?<![\p{L}\d])([A-Z][A-Z0-9.]{0,9}|Caja)\s+\$\s*([\d.]+)/gu)) {
    const amount = parseChileanNumber(m[2]!);
    if (m[1] === "Caja") cash += amount;
    else positions.push({ ticker: m[1]!, amount });
  }
  const sum = positions.reduce((s, p) => s + p.amount, cash);
  return positions.length > 0 && sum === total && parseChileanNumber(list[2]!) === total ? { positions, cash } : null;
}

/** The first day on or after `fromYmd` whose day of the month is `day` («Se pagará el jueves 08»). */
export function nextDayOfMonth(fromYmd: string, day: number): string {
  const d = new Date(`${fromYmd}T00:00:00Z`);
  for (let i = 0; i <= 31; i++) {
    if (d.getUTCDate() === day) return d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  throw new Error(`No day ${day} within a month of ${fromYmd}`);
}

/**
 * Fintual's peso retiro request («Pediste retirar de / desde <goal>», and in 2024 «Pediste un retiro
 * de <goal>»), two body layouts:
 * - to the bank: «El <weekday> <dd> de <month> a las <hh:mm> nos pediste un retiro de $<amount> pesos
 *   chilenos desde tu inversión <goal>. Lo recibirás el <weekday> <d> de <month> antes de las
 *   18:00 en tu cuenta <n> del Banco <bank>. Puedes cancelarlo en retiros pendientes antes del
 *   <d> de <month> a las 11:59 hrs Se retirará de: <fund>» (the 2024 mail adds «El monto final podría
 *   variar según el valor cuota del día de cierre»);
 * - to the Fintual balance (since 2026-09-27): «… pediste un retiro de $<amount> pesos chilenos desde
 *   <goal> . Se retirará de: <fund> Quedará disponible para invertir en Fintual el <weekday> <d>
 *   de <month> antes de las 18:00. El monto final podría variar … Puedes cancelarlo en retiros
 *   pendientes antes del <weekday> <d> de <month> a las 11:59.»
 * Printed dates carry no year: the request's own day is the latest such date on or before the
 * mail's Chile day, the expected day and the deadline the next on or after it («antes de hoy» is
 * the mail's day). What does not read is left out (the request stays incomplete), never guessed.
 */
function fintualPesoRetiroRequest(goalRaw: string, snippet: string, date: string): Partial<BrokerEmailEvent> {
  const sent = new Date(date);
  const out: Partial<BrokerEmailEvent> = { currency: "clp" };
  const goal = goalNameFromPrinted(goalRaw);
  if (goal) out.goal_name = goal;
  if (Number.isNaN(sent.getTime())) return out;
  const mailDay = chileDayOf(sent);
  const request =
    /El (\p{L}+) (\d{1,2}) de (\p{L}+) a las (\d{1,2}):(\d{2}) (?:nos )?pediste un retiro de \$\s*(\d{1,3}(?:\.\d{3})*) pesos chilenos/iu.exec(
      snippet
    );
  if (request) {
    out.amount = parseChileanNumber(request[6]!);
    const day = yearlessSpanishDate(mailDay, { weekday: request[1], day: request[2]!, month: request[3]! }, "on_or_before");
    const at = day ? chileWallClockIso(day, Number(request[4]), Number(request[5])) : null;
    if (at) out.requested_at = at;
  }
  const fund = /Se retirar[áa] de:\s*(.+?)\s*(?=Si tienes|Quedar[áa]|Lo recibir|Todo esto|El monto final|👀|$)/iu.exec(snippet);
  if (fund && fund[1]!.trim()) out.fund_name = fund[1]!.trim();
  const toBank =
    /Lo recibir[áa]s el (?:(\p{L}+) )?(\d{1,2}) de (\p{L}+) antes de las \d{1,2}:\d{2} en tu cuenta (\d+) del Banco/iu.exec(snippet);
  const toBalance = /Quedar[áa] disponible para invertir en Fintual el (?:(\p{L}+) )?(\d{1,2}) de (\p{L}+)/iu.exec(snippet);
  // Exactly one destination: a mail that names both (or neither) is not read as either.
  const expected = toBank && !toBalance ? toBank : toBalance && !toBank ? toBalance : null;
  if (expected) {
    const due = yearlessSpanishDate(mailDay, { weekday: expected[1], day: expected[2]!, month: expected[3]! }, "on_or_after");
    if (due) out.due_on = due;
    if (toBank) {
      out.paid_to = "bank";
      out.destination_account = toBank[4]!;
    } else {
      out.paid_to = "fintual";
    }
  }
  const cancel =
    /Puedes cancelarlo en retiros pendientes antes (?:de hoy|del (?:(\p{L}+) )?(\d{1,2}) de (\p{L}+)) a las (\d{1,2}):(\d{2})/iu.exec(snippet);
  if (cancel) {
    const day = cancel[3]
      ? yearlessSpanishDate(mailDay, { weekday: cancel[1], day: cancel[2]!, month: cancel[3] }, "on_or_after")
      : mailDay;
    const until = day ? chileWallClockIso(day, Number(cancel[4]), Number(cancel[5])) : null;
    if (until) out.cancel_until = until;
  }
  out.amount_final = !/El monto final podr[íi]a variar/i.test(snippet);
  return out;
}

/**
 * Fintual's «Solicitud de retiro cancelada»: «El retiro de fondos de tu objetivo "<goal>" que
 * solicitaste el <d> de <month> a las <hh:mm> de $ <amount> ha quedado cancelado Número de Orden:
 * <n> Fecha de Orden: <weekday> <dd> de <month> de <yyyy> <hh:mm> GMT -03:00». The order date
 * carries the year; the title's day and minute must be the same, else the request minute is left
 * out (incomplete). The instant is that Chile wall-clock minute under Santiago's own offset
 * (`chileWallClockIso`, as the request mail's), never the printed «GMT …», which may stay −03:00
 * through Chile's winter: the two mails must name the same instant for the cancellation to find
 * its request.
 */
function fintualRetiroCancellation(snippet: string): Partial<BrokerEmailEvent> {
  const out: Partial<BrokerEmailEvent> = { currency: "clp" };
  const title =
    /El retiro de fondos de tu objetivo\s*["“]([^"”]+)["”]\s*que solicitaste el\s+(\d{1,2}) de (\p{L}+) a las (\d{1,2}):(\d{2}) de \$\s*(\d{1,3}(?:\.\d{3})*) ha quedado cancelado/iu.exec(
      snippet
    );
  if (title) {
    const goal = goalNameFromPrinted(title[1]!);
    if (goal) out.goal_name = goal;
    out.amount = parseChileanNumber(title[6]!);
  }
  const order = /N[úu]mero de Orden:\s*(\d+)/i.exec(snippet);
  if (order) out.order_number = order[1]!;
  const orderDate =
    /Fecha de Orden:\s*(?:\p{L}+ )?(\d{1,2}) de (\p{L}+) de (\d{4}) (\d{1,2}):(\d{2}) GMT\s*([+-])(\d{1,2}):(\d{2})/iu.exec(snippet);
  if (title && orderDate) {
    const month = monthFromSpanishName(orderDate[2]!);
    const ymd = month == null ? null : ymdOf(Number(orderDate[3]), month, Number(orderDate[1]));
    const sameMinute =
      Number(title[2]) === Number(orderDate[1]) &&
      monthFromSpanishName(title[3]!) === month &&
      Number(title[4]) === Number(orderDate[4]) &&
      title[5] === orderDate[5];
    const at = ymd && sameMinute ? chileWallClockIso(ymd, Number(orderDate[4]), Number(orderDate[5])) : null;
    if (at) out.requested_at = at;
  }
  return out;
}

type Matcher = {
  kind: BrokerEmailKind;
  is_transaction: boolean;
  re: RegExp;
  /** Pull fields out of the subject match plus the snippet. */
  read?: (m: RegExpExecArray, snippet: string, date: string) => Partial<BrokerEmailEvent>;
};

/**
 * A Fintual «Invertiste / Vendiste US $X dólares … N acciones de <fund>» mail: amount, shares and
 * fund from the subject, the fill price from the body («Precio de la acción US $ 99,50», Chilean
 * format) when the preview carries it. A price that does not explain the trade (shares × price more
 * than 1 % off the amount) is a misread, and throws.
 */
function fintualTradeFromSubject(m: RegExpExecArray, snippet: string): Partial<BrokerEmailEvent> {
  const amount = parseChileanNumber(m[1]!);
  const units = decimalString(m[2]!);
  // «La compra fue a US $ X la acción» until 2026-02.
  const priceMatch = /(?:Precio de la acci[óo]n|La compra fue a) US \$\s*([\d.,]*\d)/i.exec(snippet);
  const price = priceMatch ? parseChileanNumber(priceMatch[1]!) : null;
  // Those older mails print four decimals of a share, which for a small reinvestment is more than 1 % of it.
  const rounding = 0.5 * 10 ** -(units.split(".")[1]?.length ?? 0);
  if (price != null && Math.abs(Number(units) * price - amount) > amount * 0.01 + rounding * price) {
    throw new Error(`Fintual trade mail: ${units} shares × US$${price} does not make US$${amount} («${m[0]}»)`);
  }
  return {
    amount,
    units,
    fund_name: m[3]!.trim(),
    currency: "usd",
    ...(price != null ? { price } : {}),
  };
}

/**
 * A Fintual «Vendiste N acciones de <fund>» mail (first seen 2026-12-21): shares and fund from the
 * subject, the rest from the body — «Cantidad de acciones N» (must be the subject's), «Precio por
 * acción US $ P», «Total US $ T», «Comisión US $ C», «Recibiste US $ R». The amount is what reached
 * the dollar wallet (R). A commission is not booked by the mail planner, so a non-zero one throws;
 * a price that does not explain the total (more than 1 % off) is a misread and throws. A preview cut
 * before «Recibiste» leaves the amount null: the mail is incomplete, for a person.
 */
function fintualSharesSaleFromSnippet(m: RegExpExecArray, snippet: string): Partial<BrokerEmailEvent> {
  const units = decimalString(m[1]!);
  const fund = m[2]!.trim();
  const read = (re: RegExp) => {
    const hit = re.exec(snippet);
    return hit ? parseChileanNumber(hit[1]!) : null;
  };
  const stated = /Cantidad de acciones\s+([\d.,]+)/i.exec(snippet);
  if (stated && decimalString(stated[1]!) !== units) {
    throw new Error(`Fintual sale mail: the subject says ${units} shares, the body ${stated[1]} («${m[0]}»)`);
  }
  const price = read(/Precio por acci[óo]n US \$\s*([\d.,]+)/i);
  const total = read(/Total US \$\s*([\d.,]+)/i);
  const commission = read(/Comisi[óo]n US \$\s*([\d.,]+)/i);
  const received = read(/Recibiste US \$\s*([\d.,]+)/i);
  if (commission != null && commission !== 0) {
    throw new Error(`Fintual sale mail: a commission of US$${commission} is not booked by the mail import («${m[0]}»)`);
  }
  if (price != null && total != null && Math.abs(Number(units) * price - total) > total * 0.01) {
    throw new Error(`Fintual sale mail: ${units} shares × US$${price} does not make US$${total} («${m[0]}»)`);
  }
  return {
    amount: received,
    units,
    fund_name: fund,
    currency: "usd",
    ...(price != null ? { price } : {}),
  };
}

/**
 * Racional's snippet: "Acciones compradas 25 Precio promedio US$50 Monto comprado
 * US$1250". The Margin-era template renders BOTH table column headers before each value
 * ("Acciones compradas Acciones vendidas 12.5 … Monto comprado Monto vendido US$6250")
 * — the subject («Invertiste en …» / «Vendiste …») is what says whether the single value is the
 * buy or the sale column. The sale mail uses the same template (first seen 2026-11-23).
 */
const RE_RACIONAL_BODY =
  /Acciones\s+compradas\s+(?:Acciones\s+vendidas\s+)?([\d.,]+)\s+Precio\s+promedio\s+US\$\s*([\d.,]+)\s+Monto\s+comprado\s+(?:Monto\s+vendido\s+)?US\$\s*([\d.,]+)/i;

/** Templates that move no money, each its own `notice` matcher. */
function notices(res: readonly RegExp[]): Matcher[] {
  return res.map((re) => ({ kind: "notice", is_transaction: false, re }));
}

/**
 * Whether a subject no template reads names money or a trade: an amount, a currency, or a verb a
 * broker's movement mails use. Such a mail is likely a new movement template, and the broker's
 * notice marks its pattern.
 */
export function subjectNamesMoney(subject: string): boolean {
  const s = foldAccents(subject).toLowerCase();
  return (
    /(?:\$|\busd\b|\bclp\b|\bus\s?\$)/.test(s) ||
    /\d[\d.,]*\s*(?:acciones|cuotas|dolares|pesos)\b/.test(s) ||
    /\b(?:vendiste|invertiste|invertimos|compraste|recibiste|recibimos|retiraste|retiro|pagamos|depositaste|deposito|dividendo|dividendos|abono|transferencia|acciones|cuotas)\b/.test(s)
  );
}

/**
 * The company or fund name Fintual's dividend mail prints beside its ticker: until 2026-08 «Recibiste un dividendo de
 * <name> por US $ …», since then a heading «Recibiste un dividendo de <name>. Hola …» over a body that puts the
 * ticker there instead. Null when it prints none, two that differ, or one its transfer encoding broke («=»).
 */
function fintualDividendName(ticker: string, snippet: string): string | null {
  const names = new Set<string>();
  for (const said of normalizeSubject(snippet).split(/Recibiste un dividendo de /i).slice(1)) {
    const name = (/^(.+?) por US \$/.exec(said) ?? /^(.+?)\.\s+Hola\b/.exec(said))?.[1]?.trim();
    if (name && name.toUpperCase() !== ticker) names.add(name);
  }
  const [name, ...others] = names;
  return name != null && others.length === 0 && name.length <= 200 && !/[=<>]/.test(name) ? name : null;
}

const FINTUAL_MATCHERS: Matcher[] = [
  {
    // "Recibiste un dividendo de SPY por 2,50 dólares" (template until 2026-08) — and, since
    // 2026-09, just "Recibiste un dividendo de VTBBB": the amount moved to the
    // body («Recibiste un dividendo de VTBBB por US $6,80 y lo asignamos a tu cuenta»). Without
    // an amount anywhere the event stays a transaction but incomplete (a nudge), never silent.
    kind: "dividend",
    is_transaction: true,
    re: /^Recibiste un dividendo de ([A-Z][A-Z0-9.]{0,9})(?: por ([\d.,]+) d[óo]lares)?\s*$/i,
    read: (m, snippet) => {
      const ticker = m[1]!.toUpperCase();
      const body = new RegExp(
        `Recibiste un dividendo de ${escapeRegExp(ticker)} por US \\$\\s*([\\d.,]+)`,
        "i"
      ).exec(snippet);
      const amountRaw = m[2] ?? body?.[1];
      return {
        ticker,
        fund_name: fintualDividendName(ticker, snippet),
        currency: "usd",
        ...(amountRaw ? { amount: parseChileanNumber(amountRaw) } : {}),
      };
    },
  },
  {
    // "Invertiste US $2,50 dólares en 0,005555555 acciones de State Street SPDR S&P 500 ETF Trust"
    kind: "buy",
    is_transaction: true,
    re: /^Invertiste (?:US \$\s*)?([\d.,]+) d[óo]lares en ([\d.,]+) acciones de (.+)$/i,
    // The body states the fill price: «Monto invertido US $ 1.000,00 Precio de la acción US $ 99,50».
    read: (m, snippet) => fintualTradeFromSubject(m, snippet),
  },
  {
    // "Vendiste US $1.234,57 dólares de 12,345678901 acciones de Vitest Mining Corporation" — a sale:
    // the proceeds go to the Fintual dollar wallet. Same shape as the «Invertiste …» buy.
    kind: "sell",
    is_transaction: true,
    re: /^Vendiste US \$\s*([\d.,]+) d[óo]lares de ([\d.,]+) acciones de (.+)$/i,
    read: (m, snippet) => fintualTradeFromSubject(m, snippet),
  },
  {
    // "Vendiste 12,345678901 acciones de <fund>" (2026-12-21) — a sale of a whole position, the
    // amount only in the body (`fintualSharesSaleFromSnippet`).
    kind: "sell",
    is_transaction: true,
    re: /^Vendiste ([\d.,]+) acciones de (.+)$/i,
    read: (m, snippet) => fintualSharesSaleFromSnippet(m, snippet),
  },
  {
    // "Reinvertimos tu dividendo de VTBBB" — the DRIP fill since 2026-09 (was an «Invertiste …
    // acciones de <fund name>» mail). Ticker in the subject; amount, price and share count in the
    // body: «Monto invertido US $6,80 Precio de la acción US $195,25 Acciones compradas
    // 0,034827145» — Chilean number format, the share count kept as a decimal string.
    kind: "buy",
    is_transaction: true,
    re: /^Reinvertimos tu dividendo de ([A-Z][A-Z0-9.]{0,9})\s*$/i,
    read: (m, snippet) => {
      const amount = /Monto invertido US \$\s*([\d.,]+)/i.exec(snippet);
      const price = /Precio de la acci[óo]n US \$\s*([\d.,]+)/i.exec(snippet);
      const units = /Acciones compradas\s+([\d.,]+)/i.exec(snippet);
      return {
        ticker: m[1]!.toUpperCase(),
        currency: "usd",
        ...(amount ? { amount: parseChileanNumber(amount[1]!) } : {}),
        ...(price ? { price: parseChileanNumber(price[1]!) } : {}),
        ...(units ? { units: decimalString(units[1]!) } : {}),
      };
    },
  },
  {
    // "Invertiremos US $2,50 de tus dólares en …" — the order, not the fill. Not a movement:
    // the matching "Invertiste" arrives when it executes, and counting both would double.
    kind: "order_placed",
    is_transaction: false,
    re: /^Invertiremos (?:US \$\s*)?([\d.,]+)/i,
    read: (m) => ({ amount: parseChileanNumber(m[1]!), currency: "usd" }),
  },
  {
    // A peso retiro asked for (`fintualPesoRetiroRequest`): not money moving yet — the matching
    // «Pagamos tu retiro» is — but the server keeps it as a pending arrival until that lands.
    kind: "withdrawal_requested",
    is_transaction: true,
    re: /^Pediste (?:retirar (?:\$\s*[\d.]+ )?(?:de|desde)|un retiro de)\s+(.+)$/i,
    read: (m, snippet, date) => fintualPesoRetiroRequest(m[1]!, snippet, date),
  },
  {
    // «Solicitud de retiro cancelada»: the request named by goal, amount and request minute.
    kind: "withdrawal_cancelled",
    is_transaction: true,
    re: /^Solicitud de retiro cancelada\s*$/i,
    read: (_m, snippet) => fintualRetiroCancellation(snippet),
  },
  {
    // "Retiro en dólares confirmado" (2026-10-05): a dollar withdrawal Fintual will wire to a bank
    // account, cancellable until the day before. «Recibirás US $1188,93 Retiraste desde Dólares
    // US $1274,53 Comisión US $10,00 Cuenta 1234509876 del Banco Santander Chile Solicitado el
    // lunes 05 de octubre a las 19:22 Se pagará el jueves 08 antes de las 18:00». No mail says
    // when it was paid: the server keeps it until the banks' mails about the wire arrive.
    kind: "withdrawal_requested",
    is_transaction: true,
    re: /^Retiro en d[óo]lares confirmado/i,
    read: (_m, snippet, date) => {
      const net = /Recibir[áa]s US \$\s*([\d.,]*\d)/i.exec(snippet);
      const gross = /Retiraste desde D[óo]lares US \$\s*([\d.,]*\d)/i.exec(snippet);
      const fee = /Comisi[óo]n US \$\s*([\d.,]*\d)/i.exec(snippet);
      const account = /Cuenta (\d+) del Banco/i.exec(snippet);
      const payDay = /Se pagar[áa] el \S+ (\d{1,2})\b/i.exec(snippet);
      // A mail missing any of these, or whose figures do not add up, stays incomplete: the server
      // lists it for a human instead of booking a wire against it. Never thrown — one odd mail
      // must not stop every other broker mail from importing.
      if (!net || !gross || !fee || !account || !payDay) return { currency: "usd" as const };
      let amount: number, gross_amount: number, feeAmount: number;
      try {
        [amount, gross_amount, feeAmount] = [net, gross, fee].map((x) => parseFintualDollars(x[1]!)) as [number, number, number];
      } catch {
        return { currency: "usd" as const };
      }
      if (Math.round(gross_amount * 100) - Math.round(feeAmount * 100) !== Math.round(amount * 100)) {
        return { currency: "usd" as const, gross_amount };
      }
      const sent = new Date(date);
      if (Number.isNaN(sent.getTime())) return { currency: "usd" as const };
      return {
        amount,
        gross_amount,
        currency: "usd" as const,
        destination_account: account[1]!,
        due_on: nextDayOfMonth(chileDayOf(sent), Number(payDay[1]!)),
      };
    },
  },
  {
    kind: "withdrawal_paid",
    is_transaction: true,
    re: /^Pagamos tu retiro(?: de\s+(.+))?$/i,
    read: (m, snippet) => paidRetiro({ goal: m[1] }, snippet),
  },
  {
    // The same event until 2025-10 («Te transferimos $ X») and in 2020 («Te depositamos $ X»): the goal is in the body.
    kind: "withdrawal_paid",
    is_transaction: true,
    re: /^Te (?:transferimos|depositamos) \$\s*([\d.]+)$/i,
    read: (m, snippet) => paidRetiro({ amount: m[1] }, snippet),
  },
  // Pesos that bought cuotas (`fintualFundMail.ts`): of a wire, of the Fintual balance, of the State's bonus.
  { kind: "goal_investment", is_transaction: true, re: /^Invertimos tu dep[óo]sito$/i, read: (_m, snippet, date) => fundInvestment("deposit", snippet, date) },
  { kind: "goal_investment", is_transaction: true, re: /^Invertimos tu plata en .+$/i, read: (_m, snippet, date) => fundInvestment("broker_balance", snippet, date) },
  { kind: "goal_investment", is_transaction: true, re: /^Invertimos tu beneficio (?:estatal APV-[AB]|del Estado)$/i, read: (_m, snippet, date) => fundInvestment("state_bonus", snippet, date) },
  { kind: "goal_transfer", is_transaction: true, re: /^Movimos \$\s*([\d.]+) a (.+)$/i, read: (m, snippet) => goalMove(m[1]!, m[2]!, snippet) },
  {
    // A deposit assigned to a goal, or a transfer from another APV: the investment's own mail follows with its cuotas.
    kind: "deposit_announced",
    is_transaction: true,
    re: /^(?:Tu dep[óo]sito|Tu traspaso de APV) se asign[óo](?: a '(.+)')?$/i,
    read: (m, snippet) => announcedDeposit({ goal: m[1] }, snippet),
  },
  {
    // «¿Dónde asignamos tu depósito de $ X del día D de M?», «Elige dónde asignar tu depósito de …». Its day is
    // UTC's, so a deposit of the evening prints tomorrow: the mail's own day is the deposit's.
    kind: "deposit_announced",
    is_transaction: true,
    re: /d[óo]nde asign(?:amos|ar) tu dep[óo]sito de \$\s*([\d.]+) del d[íi]a \d{1,2} de \p{L}+\??$/iu,
    read: (m, snippet) => announcedDeposit({ amount: m[1] }, snippet),
  },
  {
    // 2018, before the investment had a mail of its own: these are the only mail of their deposit.
    kind: "deposit_announced",
    is_transaction: true,
    re: /^Recibimos (?:un dep[óo]sito tuyo|tu primer dep[óo]sito para '(.+)')$/i,
    read: (m, snippet) => announcedDeposit({ goal: m[1] }, snippet),
  },
  {
    // A direct debit asked of the bank («Se descontará de tu banco en 1 día hábil y llegará a Fintual al día hábil siguiente»).
    kind: "deposit_announced",
    is_transaction: true,
    re: /^Pediste traspasar desde tu cuenta de banco$/i,
    read: (_m, snippet) => announcedDeposit({}, snippet),
  },
  {
    // "Recibimos tu depósito" (since 2026-10): a wire landed in the Fintual balance, waiting to be
    // invested («Recibimos tus $700.000 Decide cómo los quieres invertir. Si no lo haces dentro de
    // los próximos 7 días, devolveremos el depósito…»). The amount is only in the body.
    // Digit-terminated: the sentence may run straight on after the amount.
    kind: "deposit",
    is_transaction: true,
    re: /^Recibimos tu dep[óo]sito\s*$/i,
    read: (_m, snippet) => {
      const body = /Recibimos tus \$\s*([\d.,]*\d)/i.exec(snippet);
      return body ? { amount: parseChileanNumber(body[1]!), currency: "clp" as const } : {};
    },
  },
  {
    // "Compraste dólares": pesos of the Fintual balance converted to dollars — «Compraste US $
    // 500,00 El lunes 7 de octubre a las 12:00 con tus $500.000 pesos chilenos compraste US $
    // 500,00 a un tipo de cambio de $1.000,00 CLP/USD». The same event as Racional's «Agregaste USD
    // … a tu Billetera»: dollars bought (amount), the pesos paid (clp_amount), the rate (price).
    kind: "wallet_funded",
    is_transaction: true,
    re: /^Compraste d[óo]lares\s*$/i,
    read: (_m, snippet) => {
      const usd = /Compraste US \$\s*([\d.,]*\d)/i.exec(snippet);
      const clp = /con tus \$\s*([\d.,]*\d) pesos/i.exec(snippet);
      const rate = /tipo de cambio de \$\s*([\d.,]*\d)/i.exec(snippet);
      return {
        currency: "usd" as const,
        ...(usd ? { amount: parseChileanNumber(usd[1]!) } : {}),
        ...(clp ? { clp_amount: parseChileanNumber(clp[1]!) } : {}),
        ...(rate ? { price: parseChileanNumber(rate[1]!) } : {}),
      };
    },
  },
  {
    kind: "cash_returned",
    is_transaction: true,
    re: /^Devolvimos tu saldo/i,
    read: (_m, snippet) => {
      const body = /Devolvimos (?:tus|los)? ?\$\s*([\d.,]*\d)/i.exec(snippet);
      const destination = /La transferencia se hizo el .+? a tu cuenta (\d+) del\b/i.exec(snippet);
      return {
        ...(body ? { amount: parseChileanNumber(body[1]!), currency: "clp" as const } : {}),
        ...(destination ? { destination_account: destination[1]! } : {}),
      };
    },
  },
  { kind: "certificate", is_transaction: false, re: /^Certificado de Transacciones/i },
  { kind: "statement", is_transaction: false, re: /^(Cartola mensual|Confirmaci[óo]n de transacciones)/i },
  // «Operación Renta <año tributario> por tus inversiones…»: the yearly tax mail that carries the
  // DJ 1929 file, a document `fetch:fintual-dj1929` reads (`email/fintualDj1929.ts`, whose subject
  // rule this repeats; a test holds the two together). It states no movement.
  { kind: "certificate", is_transaction: false, re: /^Operaci[óo]n Renta \d{4}\b/i },
  // Known templates that move no money (2026-07 … 2026-12): each is read here so it is not left
  // unclassified. Money a mail below speaks of is booked from another source, named beside it.
  ...notices([
    /^C[óo]digo para entrar$/i,
    /^Nueva passkey agregada$/i,
    /^Agregaste una nueva cuenta bancaria$/i,
    /^[A-Z][A-Z0-9&. -]+ Important Information$/,
    /^Your Prospectus Documents Are Available Online$/i,
    // A reminder that a deposit waits to be invested: «Recibimos tu depósito» booked it.
    /^Tienes disponible para invertir$/i,
    // The dollar retiro paid: the wire's own mails book it (`bank_account.incoming_wires`).
    /^Pagamos tu retiro en d[óo]lares$/i,
    // The boleta for a dollar retiro's commission: a tax document.
    /^Emitimos tu boleta de retiro en d[óo]lares$/i,
    // The wallet's cash interest: `import:fintual-wallet` books it from Fintual's own list.
    /^Tus d[óo]lares generaron intereses$/i,
    // An order cancelled before it filled moves nothing.
    /^Cancelaste tu compra de [A-Z][A-Z0-9.]{0,9}$/,
    /^Cancelaste tu inversi[óo]n en [^$]+$/i,
    // The 2020 request of a retiro: «Te depositamos $ X» is its payment.
    /^Retiro de dinero de [^$]+$/i,
    // 2019: each goal's balance and net deposits of a day, no movement.
    /^Tu inversi[óo]n en Fintual$/i,
    /^Certificado de inversi[óo]n(?: en Acciones)?$/i,
    /^(?:Copia (?:de )?)?Contratos? (?:de|Administraci[óo]n) [^$]+$/i,
    /^(?:Folletos de los fondos|(?:Estos son los|Los) costos de nuestros fondos|Informe (?:anual )?de costos de los fondos Fintual)$/i,
    /^(?:Bienvenido a Fintual!|Verificaci[óo]n de identidad exitosa|¿Qu[ée] nos pas[óo]\?.*|¿Has hecho un dep[óo]sito a plazo alguna vez\?)$/iu,
    /^(?:Ya puedes invertir en Acciones|Ahora tus d[óo]lares generar[áa]n rentabilidad|[ÚU]ltima oportunidad para actualizar estado laboral)$/iu,
    /^Aprovecha y optimiza tu declaraci[óo]n de impuestos \d{4}$/i,
  ]),
  // «Pediste comprar ANT»: the order, not the fill (like «Invertiremos …»).
  // Orders over a goal's pesos: «Invertimos tu plata en …» and «Movimos …» are the fills.
  { kind: "order_placed", is_transaction: false, re: /^Invertiremos tu plata en .+$/i },
  { kind: "order_placed", is_transaction: false, re: /^Pediste mover \$\s*[\d.]+ de .+$/i },
  { kind: "order_placed", is_transaction: false, re: /^Pediste (?:comprar|vender) [A-Z][A-Z0-9.]{0,9}$/ },
];

/** A Racional trade mail's fill from the body (US-formatted, unlike sibling subjects). */
function racionalTradeFromBody(m: RegExpExecArray, snippet: string): Partial<BrokerEmailEvent> {
  const body = RE_RACIONAL_BODY.exec(snippet);
  return {
    ticker: m[1]!.toUpperCase(),
    units: body ? decimalString(body[1]!) : null,
    price: body ? parseUsNumber(body[2]!) : null,
    amount: body ? parseUsNumber(body[3]!) : null,
    currency: "usd",
  };
}

const RACIONAL_MATCHERS: Matcher[] = [
  {
    // "Invertiste en Silver Trust ETF iShares (SLV)" — units/price/amount live in the body.
    kind: "buy",
    is_transaction: true,
    re: /^Invertiste en .+?\(([A-Z][A-Z0-9.]{0,9})\)/i,
    read: racionalTradeFromBody,
  },
  {
    // "Vendiste Silver Trust ETF iShares (SLV)" (first seen 2026-11-23): «Tu orden de venta de …
    // Acciones vendidas 3.5 Precio promedio US$40.1 … Monto vendido US$140». The
    // proceeds land in Racional USD; the mail states no settlement day, the trade day is booked.
    kind: "sell",
    is_transaction: true,
    re: /^Vendiste .+?\(([A-Z][A-Z0-9.]{0,9})\)/i,
    read: racionalTradeFromBody,
  },
  {
    // "Recibiste USD $<amount> en dividendos de <ticker>" — the template since 2026-09-18 carries an
    // amount in the subject, but it is the GROSS dividend: Racional credits the net after the
    // 15% US withholding, and nothing in the mail says so. Booking the subject figure
    // overstates Racional USD by every dividend's tax, so the
    // amount is kept as `gross_amount` for the record and the event stays a nudge — the crawl
    // reads gross, tax and net from Racional's own dividend record.
    kind: "dividend",
    is_transaction: true,
    re: /^Recibiste USD \$\s*([\d.,]+) en dividendos de ([A-Z][A-Z0-9.]{0,9})/i,
    read: (m) => ({
      ticker: m[2]!.toUpperCase(),
      gross_amount: parseChileanNumber(m[1]!),
      currency: "usd",
    }),
  },
  {
    // "Recibiste dividendos de VEA 💸" (until 2026-09) — instrument only: a nudge for the crawl.
    kind: "dividend",
    is_transaction: true,
    re: /^Recibiste dividendos de ([A-Z][A-Z0-9.]{0,9})/i,
    read: (m) => ({ ticker: m[1]!.toUpperCase(), currency: "usd" }),
  },
  {
    // "Agregaste USD $5.432,10 a tu Billetera" — the CLP→USD conversion, which the movements
    // list in the app does not show at all. The body carries the CLP leg: «Estos dólares los
    // compraste con tu depósito de $4.xxx.xxx, a un precio promedio de $1.000,00 por dólar.»
    kind: "wallet_funded",
    is_transaction: true,
    re: /^Agregaste USD \$\s*([\d.,]+) a tu Billetera/i,
    read: (m, snippet) => {
      // Digit-terminated: the body continues «…de $4.xxx.xxx, a un precio…» and a greedy
      // [\d.,]+ would swallow the sentence comma.
      const clp = /con tu dep[óo]sito de \$\s*([\d.,]*\d)/i.exec(snippet);
      return {
        amount: parseChileanNumber(m[1]!),
        currency: "usd" as const,
        ...(clp ? { clp_amount: parseChileanNumber(clp[1]!) } : {}),
      };
    },
  },
  {
    // "Aumentaste los dólares de tu Billetera 💸" (2026-03): the same conversion before its subject named the dollars —
    // «tus $X dólares ya están en tránsito … Estos dólares los compraste con tu depósito de $Y, a un
    // precio promedio de $Z por dólar».
    kind: "wallet_funded",
    is_transaction: true,
    re: /^Aumentaste los d[óo]lares de tu Billetera/i,
    read: (_m, snippet) => {
      const usd = /\btus \$\s*([\d.,]*\d) d[óo]lares/i.exec(snippet);
      const clp = /con tu dep[óo]sito de \$\s*([\d.,]*\d)/i.exec(snippet);
      const rate = /precio promedio de \$\s*([\d.,]*\d) por d[óo]lar/i.exec(snippet);
      return {
        currency: "usd" as const,
        ...(usd ? { amount: parseChileanNumber(usd[1]!) } : {}),
        ...(clp ? { clp_amount: parseChileanNumber(clp[1]!) } : {}),
        ...(rate ? { price: parseChileanNumber(rate[1]!) } : {}),
      };
    },
  },
  {
    // The deposit's mails of 2026-03: «Realizaste un depósito a tu Billetera de Stocks 🏦» («Depositaste $X a tu
    // Billetera de Stocks») and «<name>, invierte tu nuevo depósito 🏦» («… invertir tu depósito de $X»).
    kind: "deposit",
    is_transaction: true,
    re: /^(?:Realizaste un dep[óo]sito a tu Billetera de Stocks|\p{L}+, invierte tu nuevo dep[óo]sito)/iu,
    read: (_m, snippet) => {
      const clp = /(?:Depositaste|invertir tu dep[óo]sito de) \$\s*([\d.,]*\d)/i.exec(snippet);
      return clp ? { amount: parseChileanNumber(clp[1]!), currency: "clp" as const } : {};
    },
  },
  {
    // "Tu depósito de CLP $3.xxx.xxx está listo para invertir"
    kind: "deposit",
    is_transaction: true,
    re: /^Tu dep[óo]sito de CLP \$\s*([\d.,]+)/i,
    read: (m) => ({ amount: parseChileanNumber(m[1]!), currency: "clp" }),
  },
  {
    // "Invertiste $3.xxx.xxx en tu Portafolio IPSA 😎"
    kind: "portfolio_buy",
    is_transaction: true,
    re: /^Invertiste \$\s*([\d.,]+) en tu Portafolio/i,
    read: (m, snippet) => {
      const amount = parseChileanNumber(m[1]!);
      return { amount, currency: "clp", portfolio: portfolioPurchaseLines(snippet, amount) };
    },
  },
  {
    // "SOXX tuvo una división de acciones, y varió tu cantidad de Stocks 🤖" (2026-11-05, sent
    // before the ex-date's open). The body states both counts: «las 12.34567891 acciones que
    // tenías de SOXX pre split , ahora se convirtieron en 37.03703673 acciones post split».
    kind: "stock_split",
    is_transaction: true,
    re: /^([A-Z][A-Z0-9.]{0,9}) tuvo una divisi[óo]n de acciones/i,
    read: (m, snippet) => {
      const counts =
        /las\s+([\d.,]+)\s+acciones que ten[ií]as de\s+([A-Z][A-Z0-9.]{0,9})\s+pre\s*split\s*,?\s*ahora se convirtieron en\s+([\d.,]+)\s+acciones/i.exec(
          snippet
        );
      const ticker = m[1]!.toUpperCase();
      if (counts && counts[2]!.toUpperCase() !== ticker) {
        throw new Error(`Racional split mail names ${ticker} in the subject and ${counts[2]} in the body`);
      }
      return {
        ticker,
        units: counts ? decimalString(counts[1]!) : null,
        units_after: counts ? decimalString(counts[3]!) : null,
      };
    },
  },
  { kind: "statement", is_transaction: false, re: /^(Tus Inversiones por Racional|Transacciones Racional Stocks)/i },
  // Known templates that move no money (2026-07 … 2026-12), read so none is left unclassified.
  ...notices([
    /^As[íi] se movi[óo] tu plata en [a-záéíóú]+$/i,
    /^Cambia tu cuenta de Stocks a Margin y evita Alertas de Buena Fe$/i,
    /^Confirmaci[óo]n recibida\. Tu cuenta Margin se activa el \d{1,2} de [a-z]+$/i,
    /^Tu cuenta Margin se activar[áa] el \d{1,2} de [a-z]+$/i,
    /^Este fin de semana migramos tu cuenta a Margin: qu[ée] tener en cuenta$/i,
    /^Tu cuenta de Stocks ya es Margin$/i,
    /^\S*\s*¿Fuiste t[úu]\? Detectamos un inicio de sesi[óo]n desde un nuevo dispositivo$/iu,
    /^\d{4,8} Es tu c[óo]digo de seguridad para iniciar sesi[óo]n$/i,
    /^Prospectus Available Online for Viewing$/i,
    /^[A-Z][A-Z&. -]+ Important Information$/,
    /^Racional Mind ya disponible en tu App$/i,
    /^Te guardamos un lugar en Racional Money$/i,
    /^\S+ revisa todos los IPO en tu App$/i,
    /^Nueva Web de Racional ya disponible$/i,
    /^Reinvierte tus dividendos autom[áa]ticamente$/i,
    /^Actualizamos nuestros t[ée]rminos$/i,
    /^The Monthly [a-záéíóú]+: [^$\d]+$/i,
    /^Paga \d+% menos en la comisi[óo]n de Portafolios$/i,
    /^\S*\s*(?:Tu c[óo]digo de seguridad para iniciar sesi[óo]n|Restablecer tu contrase[ñn]a)$/iu,
    /^Racional - (?:Confirma tu correo|Contratos)$/i,
    /^Activaste Stocks Boost/i,
    /^Impuestos \d{4}: lo que necesitas saber/i,
    /^Lleg[óo] la \d+\.\d+: /i,
    /^Tus dep[óo]sitos ahora rebalancean tus Portafolios$/i,
  ]),
];

/**
 * Classify one e-mail. Unknown subjects come back as `other` with `is_transaction: false`, so
 * marketing, login alerts and prospectus notices never trigger a fetch.
 */
/**
 * Subjects arrive HTML-escaped — Fintual's purchase subject literally contains
 * `S&amp;P 500`, so a pattern written with a plain `&` silently never matches. Decoding here
 * keeps every matcher free of that trap.
 */
export function normalizeSubject(raw: string): string {
  return String(raw ?? "")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&nbsp;", " ")
    .trim();
}

export function classifyBrokerEmail(input: BrokerEmailInput): BrokerEmailEvent {
  const broker = brokerFromSender(input.sender);
  const subject = normalizeSubject(input.subject);
  const snippet = String(input.snippet ?? "");
  const base: BrokerEmailEvent = {
    broker,
    kind: "other",
    is_transaction: false,
    is_complete: false,
    ticker: null,
    fund_name: null,
    goal_name: null,
    amount: null,
    gross_amount: null,
    currency: null,
    units: null,
    units_after: null,
    price: null,
    clp_amount: null,
    paid_to: null,
    destination_account: null,
    due_on: null,
    requested_at: null,
    cancel_until: null,
    amount_final: null,
    order_number: null,
    goal_apv_regime: null,
    to_goal_name: null,
    allocations: null,
    funded_from: null,
    executed_on: null,
    executed_at: null,
    portfolio: null,
    occurred_at: input.date,
    subject,
    message_id: input.message_id ?? null,
  };
  if (!broker) return base;

  const matchers = broker === "fintual" ? FINTUAL_MATCHERS : RACIONAL_MATCHERS;
  // From 2020 to 2024 some Fintual subjects carry the broker's name before the template.
  const template = subject.replace(/^\[Fintual\]\s*/, "");
  for (const matcher of matchers) {
    const m = matcher.re.exec(template);
    if (!m) continue;
    const event: BrokerEmailEvent = {
      ...base,
      kind: matcher.kind,
      is_transaction: matcher.is_transaction,
      ...(matcher.read ? matcher.read(m, snippet, input.date) : {}),
    };
    return { ...event, is_complete: isComplete(event) };
  }
  return base;
}

export type BrokerEmailScan = {
  events: BrokerEmailEvent[];
  /** Money notifications, collapsed by Message-ID (see collapseBrokerEmailEventsByMessageId). */
  transactions: BrokerEmailEvent[];
  /**
   * Mail from a broker whose subject matched nothing. Almost always marketing — but a NEW
   * transactional template would land here too, and silently ignoring it is how a movement
   * goes missing. Reported so a changed template is noticed rather than assumed benign.
   */
  unrecognised: (BrokerEmailEvent & { snippet: string })[];
};

/** Fields whose presence makes one parse of the same mail richer than another. */
function eventRichness(e: BrokerEmailEvent): number {
  return (
    (e.amount != null ? 1 : 0) +
    (e.gross_amount != null ? 1 : 0) +
    (e.clp_amount != null ? 1 : 0) +
    (e.units != null ? 1 : 0) +
    (e.price != null ? 1 : 0) +
    (e.paid_to != null ? 1 : 0) +
    (e.destination_account != null ? 1 : 0) +
    (e.due_on != null ? 1 : 0) +
    (e.requested_at != null ? 1 : 0) +
    (e.cancel_until != null ? 1 : 0) +
    (e.amount_final != null ? 1 : 0) +
    (e.order_number != null ? 1 : 0) +
    (e.goal_name != null ? 1 : 0) +
    (e.allocations != null ? 1 : 0) +
    (e.portfolio != null ? 1 : 0) +
    (e.executed_at != null ? 1 : 0) +
    // Books nothing: it only decides between copies that say the same money.
    (e.kind === "dividend" && e.fund_name != null ? 0.5 : 0)
  );
}

/**
 * One mail can sit in several scan files: scans accumulate on disk and are all re-read every
 * run, the fetcher's IMAP `SINCE` is day-granular so the watermark message's whole day comes
 * back on the next poll, and the snippet cap changed over time. Collapse by Message-ID, keeping
 * the richest parse. Every importer that plans writes from scan files MUST go through this —
 * a duplicated retiro mail planned twice targets the same checking credit twice, and the
 * second promote throws inside the batch transaction (2026-09-01: 39 consecutive failed runs,
 * nothing written). Events without a Message-ID (hand-built inputs) pass through untouched.
 */
export function collapseBrokerEmailEventsByMessageId(
  events: readonly BrokerEmailEvent[]
): BrokerEmailEvent[] {
  const byId = new Map<string, BrokerEmailEvent>();
  const out: BrokerEmailEvent[] = [];
  for (const e of events) {
    if (!e.message_id) {
      out.push(e);
      continue;
    }
    const prev = byId.get(e.message_id);
    if (!prev || eventRichness(e) > eventRichness(prev)) byId.set(e.message_id, e);
  }
  return [...out, ...byId.values()];
}

export function scanBrokerEmails(inputs: readonly BrokerEmailInput[]): BrokerEmailScan {
  const events = inputs.map(classifyBrokerEmail);
  return {
    events,
    transactions: collapseBrokerEmailEventsByMessageId(events.filter((e) => e.is_transaction)),
    unrecognised: events.flatMap((e, i) =>
      e.broker != null && e.kind === "other" ? [{ ...e, snippet: normalizeSubject(String(inputs[i]?.snippet ?? "")) }] : []
    ),
  };
}

const NOTIFICATION_KINDS = new Set<BrokerNotification["kind"]>([
  "dividend",
  "buy",
  "sell",
  "deposit",
  "withdrawal_paid",
  "cash_returned",
  "wallet_funded",
  "portfolio_buy",
  "withdrawal_requested",
  "withdrawal_cancelled",
  "stock_split",
  "goal_investment",
  "goal_transfer",
  "deposit_announced",
]);

/** One money mail as the server's canonical notification. */
export function toBrokerNotification(e: BrokerEmailEvent): BrokerNotification {
  if (!e.message_id) throw new Error(`Broker e-mail «${e.subject}» has no Message-ID`);
  const kind = e.kind as BrokerNotification["kind"];
  if (!NOTIFICATION_KINDS.has(kind)) throw new Error(`Broker e-mail «${e.subject}»: ${e.kind} is not a money notification`);
  const occurred = new Date(e.occurred_at);
  if (Number.isNaN(occurred.getTime())) throw new Error(`Broker e-mail «${e.subject}» has an unparseable date "${e.occurred_at}"`);
  return {
    message_id: e.message_id,
    occurred_at: occurred.toISOString(),
    subject: e.subject,
    kind,
    ticker: e.ticker,
    fund_name: e.fund_name,
    goal_name: e.goal_name,
    amount: e.amount,
    gross_amount: e.gross_amount,
    currency: e.currency,
    units: e.units,
    price: e.price,
    clp_amount: e.clp_amount,
    paid_to: e.paid_to === "fintual" ? "broker_balance" : e.paid_to,
    ...(kind === "withdrawal_requested"
      ? {
          destination_account: e.destination_account,
          due_on: e.due_on,
          requested_at: e.requested_at,
          cancel_until: e.cancel_until,
          amount_final: e.amount_final,
        }
      : {}),
    ...(kind === "withdrawal_cancelled" ? { requested_at: e.requested_at, order_number: e.order_number } : {}),
    ...((kind === "withdrawal_paid" || kind === "cash_returned") && e.destination_account != null ? { destination_account: e.destination_account } : {}),
    ...(kind === "stock_split" ? { units_after: e.units_after } : {}),
    ...(kind === "goal_investment" ? { allocations: e.allocations, funded_from: e.funded_from, executed_at: e.executed_at } : {}),
    ...(kind === "portfolio_buy" ? { portfolio: e.portfolio } : {}),
    ...(kind === "goal_transfer" ? { to_goal_name: e.to_goal_name } : {}),
    ...(e.executed_on != null ? { executed_on: e.executed_on } : {}),
    ...(e.goal_apv_regime != null ? { goal_apv_regime: e.goal_apv_regime } : {}),
  };
}

/**
 * The broker's staged mails no template reads, once each (a mail sits in several scan files), as the
 * payload's `unclassified` list: the whole set every send, so a mail a template now reads leaves it.
 */
export function unclassifiedFromScan(scan: BrokerEmailScan, broker: BrokerName): UnclassifiedBrokerMail[] {
  const byId = new Map<string, UnclassifiedBrokerMail>();
  for (const e of scan.unrecognised) {
    // Copies of one mail across scans: the longest preview wins (the snippet cap changed over time).
    const prev = byId.get(e.message_id ?? "");
    if (prev != null && (prev.snippet ?? "").length >= e.snippet.length) continue;
    if (e.broker !== broker) continue;
    if (!e.message_id) throw new Error(`Broker e-mail «${e.subject}» has no Message-ID`);
    const occurred = new Date(e.occurred_at);
    if (Number.isNaN(occurred.getTime())) throw new Error(`Broker e-mail «${e.subject}» has an unparseable date "${e.occurred_at}"`);
    byId.set(e.message_id, {
      message_id: e.message_id,
      occurred_at: occurred.toISOString(),
      subject: e.subject.slice(0, 512),
      snippet: e.snippet === "" ? null : e.snippet.slice(0, UNCLASSIFIED_SNIPPET_MAX),
      money_words: subjectNamesMoney(e.subject),
    });
  }
  return [...byId.values()].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
}

/** Every money mail one broker has sent, oldest first. */
export function brokerNotificationsFromScan(scan: BrokerEmailScan, broker: BrokerName): BrokerNotification[] {
  return scan.transactions
    .filter((e) => e.broker === broker)
    .map(toBrokerNotification)
    .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
}
