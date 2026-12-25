/**
 * AFC (Fondo de Cesantía) documents from the AFC sucursal virtual, read as `pdftotext -layout`
 * text (the server's `afcCertImport.ts` applies what they print):
 *
 * 1. **Certificado de cotizaciones previsionales acreditadas** — every cotización with período,
 *    empleador, renta imponible, monto and the exact fecha de pago, two legs per período, closed
 *    by a `TOTAL` line the parse must reproduce.
 * 2. **Estado cuatrimestral** (cartola) — saldo inicial / final with their dates, the period's
 *    cotizaciones (by mes de pago), ganancia, comisiones; every printed identity is checked. The
 *    2019 cartolas are another layout (`parseTableCartola`).
 *
 * Fail-fast: a layout change surfaces as a thrown error, never as a skipped cotización.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { parseChileanNumber, type UnemploymentFundDocumentsPayload } from "nw-tracker-contracts";

const SPANISH_MONTHS: Record<string, number> = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

function normalizeWord(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

/** `Septiembre` → 9, or null when the word is not a Spanish month name. */
export function spanishMonthNumber(word: string): number | null {
  return SPANISH_MONTHS[normalizeWord(word)] ?? null;
}

function parseClpInteger(raw: string): number {
  const s = raw.trim().replace(/^\$\s*/, "").replace(/\./g, "");
  if (!/^-?\d+$/.test(s)) throw new Error(`afc: unparsable CLP amount «${raw}»`);
  return Number(s);
}

function ymd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function pdfTextLayout(filePath: string): string {
  const abs = filePath.trim();
  if (!abs || !fs.existsSync(abs)) throw new Error(`afc: file not found: ${filePath}`);
  return execFileSync("pdftotext", ["-layout", abs, "-"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

/** The day the file says it was made; null when it says none. A cartola prints no date of issue, and a corrected one repeats its period. */
export function pdfCreatedOn(filePath: string): string | null {
  const info = execFileSync("pdfinfo", ["-isodates", filePath], { encoding: "utf8" });
  return /^CreationDate:\s+(\d{4}-\d{2}-\d{2})/m.exec(info)?.[1] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Certificado de cotizaciones
// ---------------------------------------------------------------------------------------------

export type AfcCotizacionLeg = {
  /** `YYYY-MM` período the cotización belongs to. */
  period_ym: string;
  employer_rut: string;
  /** May be empty when the layout wrapped the name onto its own lines. */
  employer: string;
  renta_imponible_clp: number;
  amount_clp: number;
  /** Fecha de pago — the day the AFC credits the cuotas. */
  pay_ymd: string;
};

export type AfcCotizacionesCertificate = {
  legs: AfcCotizacionLeg[];
  total_clp: number;
};

const RUT_RE = /\d{1,3}(?:\.\d{3})*-[\dkK]/;
const DATA_LINE_RE = new RegExp(
  `^\\s*(?:([A-Za-zÁÉÍÓÚáéíóúñÑ]+)(?:\\s+(\\d{4}))?)?\\s*(${RUT_RE.source})\\s+(.*?)\\s*\\$([\\d.]+)\\s+\\$([\\d.]+)\\s+(\\d{2})/(\\d{2})/(\\d{4})\\s*$`
);
const BARE_MONTH_RE = /^\s*([A-Za-zÁÉÍÓÚáéíóúñÑ]+)\s*$/;
const BARE_YEAR_RE = /^\s*(\d{4})\s*$/;
const TOTAL_RE = /^\s*TOTAL\s+\$([\d.]+)\s*$/;

/**
 * Parse the certificate text. Fail-fast: every line that carries a RUT + amounts + date must
 * parse with a período (its own «Mes YYYY» prefix, or the month/year the layout printed on the
 * surrounding lines), the `TOTAL` line must exist and equal Σ montos, and every leg must be a
 * positive amount. A layout change surfaces as a thrown error, never as a skipped cotización.
 */
export function parseAfcCotizacionesCertificate(text: string): AfcCotizacionesCertificate {
  const lines = text.split(/\r?\n/);
  const legs: AfcCotizacionLeg[] = [];
  let total: number | null = null;
  let pendingMonth: number | null = null;
  let pendingPeriod: string | null = null;
  let awaitingYear: AfcCotizacionLeg[] = [];
  let inTable = false;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) continue;
    if (/Fecha de\s*$/.test(line) || /^\s*Período\b/.test(line)) {
      inTable = true;
      continue;
    }
    const total_m = TOTAL_RE.exec(line);
    if (total_m) {
      total = parseClpInteger(total_m[1]!);
      inTable = false;
      continue;
    }
    if (!inTable) continue;
    const dm = DATA_LINE_RE.exec(line);
    if (dm) {
      const [, monthWord, yearStr, rut, employer, renta, monto, dd, mm, yyyy] = dm;
      const leg: AfcCotizacionLeg = {
        period_ym: "",
        employer_rut: rut!,
        employer: (employer ?? "").trim(),
        renta_imponible_clp: parseClpInteger(renta!),
        amount_clp: parseClpInteger(monto!),
        pay_ymd: ymd(Number(yyyy), Number(mm), Number(dd)),
      };
      if (leg.amount_clp <= 0) throw new Error(`afc: non-positive cotización «${line.trim()}»`);
      if (monthWord && yearStr) {
        const mo = spanishMonthNumber(monthWord);
        if (mo == null) throw new Error(`afc: unknown month «${monthWord}» in «${line.trim()}»`);
        leg.period_ym = `${yearStr}-${String(mo).padStart(2, "0")}`;
        pendingMonth = null;
        pendingPeriod = null;
      } else if (monthWord) {
        // «Septiembre <data…>» with the year printed on the next line.
        const mo = spanishMonthNumber(monthWord);
        if (mo == null) throw new Error(`afc: unknown month «${monthWord}» in «${line.trim()}»`);
        if (awaitingYear.length > 0) throw new Error(`afc: month «${monthWord}» before the previous período's year`);
        pendingMonth = mo;
        pendingPeriod = null;
        awaitingYear.push(leg);
      } else if (pendingPeriod) {
        leg.period_ym = pendingPeriod;
      } else if (pendingMonth != null) {
        awaitingYear.push(leg);
      } else {
        throw new Error(`afc: cotización line without a período «${line.trim()}»`);
      }
      legs.push(leg);
      continue;
    }
    const ym_ = BARE_YEAR_RE.exec(line);
    if (ym_) {
      if (pendingMonth == null) throw new Error(`afc: stray year line «${line.trim()}»`);
      const period = `${ym_[1]}-${String(pendingMonth).padStart(2, "0")}`;
      if (awaitingYear.length > 0) {
        for (const l of awaitingYear) l.period_ym = period;
        awaitingYear = [];
        pendingMonth = null;
      } else {
        pendingPeriod = period;
      }
      continue;
    }
    const bm = BARE_MONTH_RE.exec(line);
    if (bm) {
      const mo = spanishMonthNumber(bm[1]!);
      if (mo != null) {
        if (awaitingYear.length > 0) throw new Error(`afc: month «${bm[1]}» before the previous período's year`);
        pendingMonth = mo;
        pendingPeriod = null;
      }
      // Any other bare word is an employer-name fragment the layout wrapped — ignored.
      continue;
    }
    // Employer fragments with several words / punctuation — ignored likewise.
  }
  if (awaitingYear.length > 0) throw new Error("afc: certificate ended with cotizaciones awaiting their year");
  if (legs.length === 0) throw new Error("afc: no cotizaciones parsed — layout changed?");
  if (total == null) throw new Error("afc: TOTAL line missing");
  const sum = legs.reduce((a, l) => a + l.amount_clp, 0);
  if (sum !== total) throw new Error(`afc: Σ cotizaciones ${sum} ≠ printed TOTAL ${total}`);
  for (const l of legs) if (!/^\d{4}-\d{2}$/.test(l.period_ym)) throw new Error("afc: leg without período");
  return { legs, total_clp: total };
}

// ---------------------------------------------------------------------------------------------
// Estado cuatrimestral (cartola)
// ---------------------------------------------------------------------------------------------

export type AfcCartola = {
  period_from_ymd: string;
  period_to_ymd: string;
  saldo_inicial_ymd: string;
  saldo_inicial_clp: number;
  cotizaciones_clp: number;
  otros_ingresos_clp: number;
  ganancia_clp: number;
  total_ingresos_clp: number;
  comisiones_clp: number;
  otros_egresos_clp: number;
  uso_cuenta_clp: number;
  total_egresos_clp: number;
  saldo_final_ymd: string;
  saldo_final_clp: number;
  detalle: { employer: string; pay_month_ym: string; amount_clp: number }[];
  /** The 2019 table layout: `cotizaciones_clp` is the printed total less the solidarity fund's share, near what was credited; no `detalle`. */
  cotizaciones_netas?: true;
  /** The day the document was made (`pdfCreatedOn`). */
  issued_on?: string;
};

/**
 * The period sentence: «período del 1 de Enero al …» under the title, or «comprende desde el 1° de enero al …» in the
 * text. Statements to 2021 print the day with an ordinal sign and may break the line anywhere in the sentence.
 */
const PERIOD_RE = /(?:per[ií]odo\s+del|comprende\s+desde\s+el)\s+(\d{1,2})[°º]?\s+de\s+([A-Za-zÁÉÍÓÚáéíóúñÑ]+)\s+al\s+(\d{1,2})[°º]?\s+de\s+([A-Za-zÁÉÍÓÚáéíóúñÑ]+)\s+de\s+(\d{4})/gi;

/** The layout this parser reads: the four totals of «Ingresos», headed by the contributions credited to the account. */
const STATEMENT_LAYOUT_RE = /Total de cotizaciones\s+Otros ingresos/;
/** The 2019 layout: balances in cuotas and pesos around a table of contributions by month of pay and of salary. */
const TABLE_LAYOUT_RE = /Saldo inicial en cuotas/;

/** Which of the two known layouts the text is; throws on any other. */
function layoutOf(text: string): "statement" | "table" {
  const statement = STATEMENT_LAYOUT_RE.test(text);
  if (statement === TABLE_LAYOUT_RE.test(text)) throw new Error("afc cartola: unknown layout");
  return statement ? "statement" : "table";
}

function periodOf(text: string): { from: string; to: string } {
  const found = [...text.matchAll(PERIOD_RE)].map((m) => ({
    from: ymd(Number(m[5]), monthOrThrow(m[2]!), Number(m[1])),
    to: ymd(Number(m[5]), monthOrThrow(m[4]!), Number(m[3])),
  }));
  const [first] = found;
  if (!first) throw new Error("afc cartola: período line not found");
  if (found.some((p) => p.from !== first.from || p.to !== first.to)) throw new Error("afc cartola: two different períodos printed");
  return first;
}

// Two renderings of the same document: the sucursal virtual's download prints `Al 31-12-2025 … (1) $1.234.567`,
// the mailed copy (2026-10-17) `Al 31/12/2025 … (1) $ 1.234.567` and a footnote on the detalle's Total line.
const SALDO_INICIAL_RE = /Al (\d{2})[-/](\d{2})[-/](\d{4})\s+\(1\)\s+\$\s?([\d.]+)/;
const SALDO_FINAL_RE = /Al (\d{2})[-/](\d{2})[-/](\d{4})\s+\(1\+2-3\)\s+\$\s?([\d.]+)/;
const AMOUNTS_RE = /\$\s?-?[\d.]+/g;
const DETALLE_ROW_RE = /^\s*(.+?)\s{2,}([A-Za-zÁÉÍÓÚáéíóúñÑ]+)-(\d{4})\s+\$\s?([\d.]+)\s*$/;

function monthOrThrow(word: string): number {
  const mo = spanishMonthNumber(word);
  if (mo == null) throw new Error(`afc cartola: unknown month «${word}»`);
  return mo;
}

const TABLE_BALANCE_ROW_RE = /^\s*(\d{2})\/(\d{2})\/(\d{4})\s+([\d.]+,\d+)\s+([\d.]+,\d+)\s+([\d.]+)\s*$/;

/**
 * The 2019 layout: each balance as cuotas × valor cuota = pesos, and one signed amount per line of
 * what moved it. It prints the contributions before the solidarity fund's share, and that share as
 * a deduction; their net is within a thousandth of what the account was credited, never exactly it, so
 * it is marked (`cotizaciones_netas`) and the months of its table, which are gross, are not read.
 */
function parseTableCartola(lines: readonly string[], period: { from: string; to: string }): AfcCartola {
  const balance = (which: "inicial" | "final"): { day: string; pesos: number } => {
    const at = lines.findIndex((l) => new RegExp(`Saldo ${which} en cuotas`).test(l));
    const row = TABLE_BALANCE_ROW_RE.exec(lines.slice(at + 1).find((l) => l.trim() !== "") ?? "");
    if (at < 0 || !row) throw new Error(`afc cartola: saldo ${which} not found`);
    const pesos = parseClpInteger(row[6]!);
    const [cuotas, valor] = [parseChileanNumber(row[4]!), parseChileanNumber(row[5]!)];
    // Both factors are printed to two decimals.
    if (Math.abs(cuotas * valor - pesos) > 0.01 * (cuotas + valor) + 1) throw new Error(`afc cartola: saldo ${which} ≠ cuotas × valor cuota`);
    return { day: ymd(Number(row[3]), Number(row[2]), Number(row[1])), pesos };
  };
  /** The signed amount at the end of the label's line: a blank is a line nothing moved. */
  const amount = (label: string, printed: "always" | "when any"): number => {
    const re = new RegExp(`(?:^|\\s)${label}(?:\\s+(-?[\\d.]+))?\\s*$`);
    const found = lines.map((l) => re.exec(l)).filter((m) => m !== null);
    if (found.length !== 1) throw new Error(`afc cartola: ${found.length} lines «${label}»`);
    const raw = found[0]![1];
    if (raw === undefined && printed === "always") throw new Error(`afc cartola: no amount beside «${label}»`);
    return raw === undefined ? 0 : parseClpInteger(raw);
  };
  const opening = balance("inicial");
  const closing = balance("final");
  const cotizaciones_clp = amount("Monto total de cotizaciones", "always") + amount("Fondo de Cesantía Solidario", "always");
  const otros_ingresos_clp = amount("Otros ingresos", "when any") + amount("Ingreso aporte 10% pensión", "when any");
  const ganancia_clp = amount("Ganancia del período", "always");
  const comisiones_clp = 0 - amount("Comisiones cobradas", "always");
  const otros_egresos_clp = 0 - amount("Otros egresos", "when any") - amount("Egreso aporte 10% pensión", "when any");
  const uso_cuenta_clp = 0 - amount("Pago de beneficios", "when any");
  const total_ingresos_clp = cotizaciones_clp + otros_ingresos_clp + ganancia_clp;
  const total_egresos_clp = comisiones_clp + otros_egresos_clp + uso_cuenta_clp;
  if (opening.pesos + total_ingresos_clp - total_egresos_clp !== closing.pesos) throw new Error("afc cartola: saldo final ≠ inicial + Σ printed lines");
  return {
    period_from_ymd: period.from,
    period_to_ymd: period.to,
    saldo_inicial_ymd: opening.day,
    saldo_inicial_clp: opening.pesos,
    cotizaciones_clp,
    otros_ingresos_clp,
    ganancia_clp,
    total_ingresos_clp,
    comisiones_clp,
    otros_egresos_clp,
    uso_cuenta_clp,
    total_egresos_clp,
    saldo_final_ymd: closing.day,
    saldo_final_clp: closing.pesos,
    detalle: [],
    cotizaciones_netas: true,
  };
}

/** Parse the cartola, cuatrimestral or annual; every printed identity is checked, a mismatch throws. */
export function parseAfcCartola(text: string): AfcCartola {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+$/, ""));
  const joined = lines.join("\n");
  const layout = layoutOf(joined);
  const period = periodOf(joined);
  if (layout === "table") return parseTableCartola(lines, period);
  const si = SALDO_INICIAL_RE.exec(joined);
  const sf = SALDO_FINAL_RE.exec(joined);
  if (!si) throw new Error("afc cartola: saldo inicial not found");
  if (!sf) throw new Error("afc cartola: saldo final not found");
  const saldo_inicial_ymd = ymd(Number(si[3]), Number(si[2]), Number(si[1]));
  const saldo_final_ymd = ymd(Number(sf[3]), Number(sf[2]), Number(sf[1]));
  const saldo_inicial_clp = parseClpInteger(si[4]!);
  const saldo_final_clp = parseClpInteger(sf[4]!);

  const amountsAfter = (headerRe: RegExp, count: number, what: string): number[] => {
    const idx = lines.findIndex((l) => headerRe.test(l));
    if (idx < 0) throw new Error(`afc cartola: «${what}» header not found`);
    for (let i = idx + 1; i < Math.min(lines.length, idx + 4); i++) {
      const found = lines[i]!.match(AMOUNTS_RE);
      if (found && found.length >= count) return found.slice(0, count).map(parseClpInteger);
    }
    throw new Error(`afc cartola: ${count} amounts under «${what}» not found`);
  };
  const [cotizaciones_clp, otros_ingresos_clp, ganancia_clp, total_ingresos_clp] = amountsAfter(
    /Total de cotizaciones/,
    4,
    "Total de cotizaciones"
  ) as [number, number, number, number];
  const [comisiones_clp, otros_egresos_clp, uso_cuenta_clp, total_egresos_clp] = amountsAfter(
    /Total comisiones/,
    4,
    "Total comisiones"
  ) as [number, number, number, number];

  const detalle: AfcCartola["detalle"] = [];
  const dStart = lines.findIndex((l) => /Detalle de cotizaciones/.test(l));
  if (dStart < 0) throw new Error("afc cartola: «Detalle de cotizaciones» not found");
  for (let i = dStart + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (/(^|\s)Total\s+\$\s?[\d.]+\s*$/.test(l) || /Beneficios del Fondo/.test(l)) break;
    const dm = DETALLE_ROW_RE.exec(l);
    if (!dm) continue;
    detalle.push({
      employer: dm[1]!.trim(),
      pay_month_ym: `${dm[3]}-${String(monthOrThrow(dm[2]!)).padStart(2, "0")}`,
      amount_clp: parseClpInteger(dm[4]!),
    });
  }

  if (cotizaciones_clp + otros_ingresos_clp + ganancia_clp !== total_ingresos_clp) {
    throw new Error("afc cartola: ingresos do not add up to the printed total");
  }
  if (comisiones_clp + otros_egresos_clp + uso_cuenta_clp !== total_egresos_clp) {
    throw new Error("afc cartola: egresos do not add up to the printed total");
  }
  if (saldo_inicial_clp + total_ingresos_clp - total_egresos_clp !== saldo_final_clp) {
    throw new Error("afc cartola: saldo final ≠ inicial + ingresos − egresos");
  }
  const detalleSum = detalle.reduce((a, d) => a + d.amount_clp, 0);
  if (detalleSum !== cotizaciones_clp) {
    throw new Error(`afc cartola: Σ detalle ${detalleSum} ≠ Total de cotizaciones ${cotizaciones_clp}`);
  }
  return {
    period_from_ymd: period.from,
    period_to_ymd: period.to,
    saldo_inicial_ymd,
    saldo_inicial_clp,
    cotizaciones_clp,
    otros_ingresos_clp,
    ganancia_clp,
    total_ingresos_clp,
    comisiones_clp,
    otros_egresos_clp,
    uso_cuenta_clp,
    total_egresos_clp,
    saldo_final_ymd,
    saldo_final_clp,
    detalle,
  };
}

export function readAfcCartolaPdf(filePath: string): AfcCartola {
  const issued = pdfCreatedOn(filePath);
  return { ...parseAfcCartola(pdfTextLayout(filePath)), ...(issued === null ? {} : { issued_on: issued }) };
}

// ---------------------------------------------------------------------------------------------
// The ingest kind
// ---------------------------------------------------------------------------------------------

/** `cert` null: the mailed cartolas alone (`importCartolasMain.ts`). */
export function unemploymentFundDocumentsPayload(
  cert: AfcCotizacionesCertificate | null,
  cartolas: readonly AfcCartola[]
): UnemploymentFundDocumentsPayload {
  return {
    provider: "afc",
    certificate: cert && {
      legs: cert.legs.map((l) => ({
        period_month: l.period_ym,
        employer_rut: l.employer_rut,
        employer: l.employer,
        taxable_income: l.renta_imponible_clp,
        amount: l.amount_clp,
        paid_on: l.pay_ymd,
      })),
      total: cert.total_clp,
    },
    statements: cartolas.map((c) => ({
      period_from: c.period_from_ymd,
      period_to: c.period_to_ymd,
      opening: { date: c.saldo_inicial_ymd, balance: c.saldo_inicial_clp },
      closing: { date: c.saldo_final_ymd, balance: c.saldo_final_clp },
      ...(c.issued_on ? { issued_on: c.issued_on } : {}),
      contributions: c.cotizaciones_clp,
      ...(c.cotizaciones_netas ? { contributions_derived: c.cotizaciones_netas } : {}),
      other_income: c.otros_ingresos_clp,
      gain: c.ganancia_clp,
      total_income: c.total_ingresos_clp,
      commissions: c.comisiones_clp,
      other_outflows: c.otros_egresos_clp,
      account_use: c.uso_cuenta_clp,
      total_outflows: c.total_egresos_clp,
      detail: c.detalle.map((d) => ({ employer: d.employer, pay_month: d.pay_month_ym, amount: d.amount_clp })),
    })),
  };
}
