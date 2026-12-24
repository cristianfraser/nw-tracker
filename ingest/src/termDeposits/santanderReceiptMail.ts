/**
 * Santander's term-deposit (DAP) receipts, from `mensajeria@santander.cl`, in the three layouts it
 * has mailed:
 *
 * - `Comprobante solicitud de inversión DAP` (the current subject): placed;
 * - `Toma de Depósito a Plazo` (the earlier subject, which carries a literal `&oacute;`): placed;
 * - `Comprobante de Cobro.`: a renewable deposit paid out. It states the last period only. The bank
 *   mails nothing when a deposit that does not renew ends, nor at each renewal.
 *
 * What a payout earned is the difference of its two amounts: the printed «Intereses ganados» has
 * been off by a renewal's interest. The heading says «plazo fijo» even on a renewable deposit;
 * «Tipo de depósito» is what tells.
 *
 * A mail with one of these subjects that does not decode throws. «Comprobante de Cobro» names no
 * product, so one whose body is not about a deposit is null, as is any other mail.
 */
import { monthFromSpanishName, parseChileanNumber, parseDdMmYyToIso, type TermDepositReceiptPayload } from "nw-tracker-contracts";
import { normalizeMailSubject } from "../email/mime.js";
import type { ArchivedMail } from "../email/mailFetcher.js";
import { SANTANDER_MAIL_SENDER } from "../email/santanderDocs.js";

/** Lower-cased, accent-free, entities and table borders gone: how a subject and a body are both read. */
function fold(text: string): string {
  return normalizeMailSubject(
    text
      .replace(/&([aeiou])acute;/gi, "$1")
      .replace(/&ntilde;/gi, "n")
      .replace(/\|/g, " ")
      .replace(/:?-{3,}:?/g, " ")
      .replace(/\*\*/g, "")
  );
}

const OPENED_SUBJECT = /^(?:comprobante solicitud de inversion dap|toma de deposito a plazo)\b/;
const COLLECTED_SUBJECT = /^comprobante de cobro\b/;

export function isSantanderTermDepositSubject(subject: string): boolean {
  const s = fold(subject);
  return OPENED_SUBJECT.test(s) || COLLECTED_SUBJECT.test(s);
}

const DATE = String.raw`(\d{2}/\d{2}/\d{4}|(?:[a-z]+,? )?\d{1,2} de [a-z]+ de \d{4})`;
const AMOUNT = String.raw`\$? ?([\d.]+(?:,\d+)?)`;
const after = (label: string, value: string) => new RegExp(String.raw`${label} ?(?:\(\$\))?[ :]*${value}`);

const FIELDS = {
  // The number sign arrives as «Nº», mangled («NÂº») or lost; the dashes of the newer layout are not part of the number.
  number: /\bna?[^a-z0-9]{0,4}(?:deposito ?:? ?)?(\d[\d-]{8,}\d)/,
  type: /tipo (?:de )?deposito ?:? ?(?:deposito a plazo )?(fijo|renovable)/,
  principal: after("monto invertido", AMOUNT),
  payout: after("monto (?:a cobrar|cobrado)", AMOUNT),
  start: after("fecha (?:de alta|inversion)", DATE),
  end: after("fecha (?:vencimiento|cobro)", DATE),
} as const;
/** «Moneda CLP», «Tipo de reajuste/divisa : Pesos», «… renovable en pesos»: what the amounts are in. */
const CURRENCY = /(?:moneda|reajuste ?\/ ?divisa) ?:? ?([a-z$]+)|(?:fijo|renovable) en ([a-z]+)/;
const PESOS = /^(?:clp|pesos?|\$)$/;

function isoOf(raw: string): string {
  const numeric = parseDdMmYyToIso(raw);
  if (numeric) return numeric;
  const long = /(\d{1,2}) de ([a-z]+) de (\d{4})$/.exec(raw);
  const month = long ? monthFromSpanishName(long[2]!) : null;
  if (!long || month == null) throw new Error(`Santander term deposit: unreadable date «${raw}»`);
  return `${long[3]}-${String(month).padStart(2, "0")}-${long[1]!.padStart(2, "0")}`;
}

function pesosOf(raw: string): number {
  const n = parseChileanNumber(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Santander term deposit: amount «${raw}» is not whole positive pesos`);
  return n;
}

export function decodeSantanderTermDepositReceipt(mail: Pick<ArchivedMail, "subject" | "text">): TermDepositReceiptPayload | null {
  if (!isSantanderTermDepositSubject(mail.subject)) return null;
  const event = OPENED_SUBJECT.test(fold(mail.subject)) ? "opened" : "collected";
  const text = fold(mail.text);
  if (event === "collected" && !/deposito a plazo/.test(text)) return null;

  const read = {} as Record<keyof typeof FIELDS, string>;
  const missing: string[] = [];
  for (const [name, pattern] of Object.entries(FIELDS) as [keyof typeof FIELDS, RegExp][]) {
    const value = pattern.exec(text)?.[1];
    if (value === undefined) missing.push(name);
    else read[name] = value;
  }
  if (missing.length > 0) throw new Error(`Santander term deposit receipt «${mail.subject}» does not decode: no ${missing.join(", ")}`);
  const unit = CURRENCY.exec(text);
  const currency = unit?.[1] ?? unit?.[2];
  if (currency === undefined || !PESOS.test(currency)) {
    throw new Error(`Santander term deposit receipt «${mail.subject}»: a deposit in «${currency ?? "no stated currency"}» is not read yet (pesos only)`);
  }
  return {
    bank: "santander",
    deposit_number: read.number.replace(/-/g, ""),
    event,
    currency: "clp",
    principal: pesosOf(read.principal),
    payout: pesosOf(read.payout),
    start_on: isoOf(read.start),
    end_on: isoOf(read.end),
    renewable: read.type === "renovable",
  };
}

/** What the receipts are searched and staged by. */
export const SANTANDER_TERM_DEPOSIT_ARCHIVE = {
  from: SANTANDER_MAIL_SENDER,
  label: "Santander term deposits",
  wantSubject: isSantanderTermDepositSubject,
  dir: "santander-dap-mail",
};

/** The mail stream the receipts are read as. */
export const SANTANDER_TERM_DEPOSIT_STREAM = "term-deposits/santander";
