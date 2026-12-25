/**
 * What the site's Cartolas view asks the bank, and what the answers say. Pure: the browser part is
 * `siteCartolas.ts`.
 *
 * For each month the view shows it asks twice. `ultCartolaHistorica` says whether a cartola was
 * issued, back to the account's first month; `DocRecientes` lists the month's documents the bank
 * still holds, of every product. The download buttons work only when the second names the account:
 * the bank states a cartola of 2019 and no longer has its PDF.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { addCalendarMonths, monthEndUtcYmd, normalizeAccountNumber } from "nw-tracker-contracts";
import type { ApiCall } from "../capture.js";
import { assertApiOk, assertGatewayReached, pick, pickString } from "./payload.js";
import { ENDPOINT } from "./routes.js";

type Call = Pick<ApiCall, "endpoint" | "status" | "requestBody" | "responseBody">;

const sameAccount = (a: string | null, b: string): boolean => a !== null && normalizeAccountNumber(a) === normalizeAccountNumber(b);

/** `CODERR` for a month with no cartola («No existe el registro buscado.»), and for one with no document. */
const NO_RECORD_CODE = "16";

/** The month and account a cartola-history call asked for, or null when the call is another. */
export function cartolaHistoryRequest(call: Pick<ApiCall, "endpoint" | "requestBody">): { month: string; account: string } | null {
  if (call.endpoint !== ENDPOINT.cartolaHistory) return null;
  const input = pick(call.requestBody, "INPUT");
  const year = pickString(input, "ANOCONSULTA");
  const month = pickString(input, "MESCONSULTA");
  const account = pickString(input, "CONTRATO");
  if (!year || !month || !account) return null;
  return { month: `${year}-${month.padStart(2, "0")}`, account };
}

/** The bank's result code, once the call and the gateway say it went through. */
function resultCode(call: Call, envelope: unknown): string {
  // Before the HTTP status: a gateway that reached nothing is temporary whatever status it came with.
  assertGatewayReached(call.responseBody, call.endpoint);
  if (call.status !== 200) throw new Error(`${call.endpoint}: HTTP ${call.status}`);
  const code = pickString(pick(envelope, "INFO"), "CODERR");
  // Neither envelope nor code: the gateway's own error, if it states one, says more.
  if (code === null) assertApiOk(call.responseBody, call.endpoint);
  if (code === null) throw new Error(`${call.endpoint}: the answer states no result`);
  return code;
}

/** The number of the month's cartola, null when the bank issued none, undefined when no call asked for the month. */
export function issuedCartola(calls: readonly Call[], account: string, month: string): string | null | undefined {
  const call = calls.findLast((c) => {
    const asked = cartolaHistoryRequest(c);
    return asked !== null && asked.month === month && sameAccount(asked.account, account);
  });
  if (!call) return undefined;
  const envelope = pick(pick(call.responseBody, "DATA"), "AS_TIB_ConsultaUltCartolaHistorica");
  const code = resultCode(call, envelope);
  if (code === NO_RECORD_CODE) return null;
  const rows = pick(pick(envelope, "OUTPUT"), "MATRIZ");
  if (code !== "00" || !Array.isArray(rows) || rows.length !== 1) {
    throw new Error(`${call.endpoint} for ${month}: code ${code}, ${Array.isArray(rows) ? rows.length : "no"} cartola row(s), expected one`);
  }
  if (!sameAccount(pickString(rows[0], "NUMEROCUENTA"), account)) throw new Error(`${call.endpoint} for ${month}: the cartola is another account's`);
  const number = pickString(rows[0], "NUMEROCARTOLA")?.trim();
  if (!number) throw new Error(`${call.endpoint} for ${month}: the cartola states no number`);
  return number;
}

/** Whether the bank still holds the account's document of `month`; undefined when no call asked for the month. */
export function documentHeld(calls: readonly Call[], account: string, month: string): boolean | undefined {
  const day = month.replace("-", "");
  const call = calls.findLast((c) => c.endpoint === ENDPOINT.recentDocuments && pickString(pick(c.requestBody, "Entrada"), "fechaDesde")?.startsWith(day));
  if (!call) return undefined;
  const envelope = pick(pick(call.responseBody, "DATA"), "DocRecientes_Response");
  const code = resultCode(call, envelope);
  if (code === NO_RECORD_CODE) return false;
  if (code !== "0" && code !== "00") throw new Error(`${call.endpoint} for ${month}: code ${code}`);
  const rows = pick(pick(envelope, "Result"), "Registro");
  if (rows == null) return false;
  if (!Array.isArray(rows)) throw new Error(`${call.endpoint} for ${month}: its documents are no list`);
  return rows.some((r) => sameAccount(pickString(r, "numeroDoc"), account));
}

/** Whether a call fetched the PDF of the account's `month`: what ties the file on disk to what was asked. */
export function isCartolaPdfCall(call: Pick<ApiCall, "endpoint" | "requestBody">, account: string, month: string): boolean {
  if (call.endpoint !== ENDPOINT.documentFile) return false;
  const input = pick(call.requestBody, "INPUT");
  return (
    pickString(input, "formato") === "PDF" &&
    sameAccount(pickString(input, "contrato"), account) &&
    pickString(input, "fechaInicio")?.startsWith(month.replace("-", "")) === true
  );
}

/** Days after a month ends until «no document» is the bank's last word on it. */
const SETTLED_AFTER_DAYS = 15;

/** Whether an answer of «none» about `month` is final. */
export function monthIsSettled(month: string, today: string): boolean {
  return addDaysIso(monthEndUtcYmd(month), SETTLED_AFTER_DAYS) <= today;
}

/** The `count` closed months before `today`, latest first. */
export function closedMonths(today: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addCalendarMonths(today.slice(0, 7), -1 - i));
}

/** The slide that shows `account` among the carousel's slide texts, or -1: a slide prints the number on a line of its own. */
export function slideOfAccount(slideTexts: readonly string[], account: string): number {
  return slideTexts.findIndex((text) => text.split("\n").some((line) => /^[\d\s-]+$/.test(line) && sameAccount(line, account)));
}
