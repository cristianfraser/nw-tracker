/** One row of the SII's DJ 1929 importer file (layout: docs/dj1929-plan.md «Layout»). Amounts are whole pesos. */
export type Dj1929CsvRow =
  | { operation: 13; name: string; taxId: string; country: string; valueDec31Clp: number; gainsClp: number; lossesClp: number }
  | {
      operation: 10;
      name: string;
      taxId: string;
      country: string;
      domicile: string;
      city: string;
      dividendsClp: number;
      taxPaidClp: number;
    }
  | {
      /** «11.- Intereses»: interest on deposits abroad (a broker's sweep, a foreign bank), per payer. */
      operation: 11;
      /** The entity that pays the interest. */
      name: string;
      /** Its tax id, only «que tuviera» (SII instructions): null prints an empty field. */
      taxId: string | null;
      country: string;
      /** The SII asks no address on an interest row; a broker's file may still print one. */
      domicile: string | null;
      city: string | null;
      /** Interest received, gross. */
      interestClp: number;
      /** Tax paid abroad; null prints an empty field (none withheld). */
      taxPaidClp: number | null;
    };

const FIELD_COUNT = 19;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
const COUNTRY = /^[A-Z]{2}$/;

function text(value: string, index: number, field: string): string {
  const where = `DJ 1929 row ${index} ${field}`;
  if (value === "") throw new Error(`${where}: empty`);
  if (value !== value.trim()) throw new Error(`${where}: leading or trailing space`);
  if (!PRINTABLE_ASCII.test(value)) throw new Error(`${where}: only printable ASCII is allowed`);
  if (value.includes(";")) throw new Error(`${where}: contains the separator ";"`);
  return value;
}

function amount(value: number, index: number, field: string): string {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`DJ 1929 row ${index} ${field}: must be a non-negative whole number of pesos, got ${String(value)}`);
  }
  return String(value);
}

function line(row: Dj1929CsvRow, index: number): string {
  const f: string[] = new Array<string>(FIELD_COUNT).fill("");
  f[0] = String(row.operation);
  f[2] = text(row.name, index, "name");
  f[3] = row.taxId == null ? "" : text(row.taxId, index, "taxId");
  f[4] = text(row.country, index, "country");
  if (!COUNTRY.test(f[4])) throw new Error(`DJ 1929 row ${index} country: expected ISO alpha-2 like "US", got "${f[4]}"`);
  f[7] = "99";
  f[8] = "000.00";
  if (row.operation !== 11 && row.taxId == null) throw new Error(`DJ 1929 row ${index} taxId: empty`);
  if (row.operation === 13) {
    f[9] = amount(row.valueDec31Clp, index, "valueDec31Clp");
    f[10] = amount(row.gainsClp, index, "gainsClp");
    f[12] = amount(row.lossesClp, index, "lossesClp");
  } else if (row.operation === 10) {
    f[5] = text(row.domicile, index, "domicile");
    f[6] = text(row.city, index, "city");
    f[10] = amount(row.dividendsClp, index, "dividendsClp");
    f[18] = amount(row.taxPaidClp, index, "taxPaidClp");
  } else if (row.operation === 11) {
    if (row.domicile != null) f[5] = text(row.domicile, index, "domicile");
    if (row.city != null) f[6] = text(row.city, index, "city");
    f[10] = amount(row.interestClp, index, "interestClp");
    if (row.taxPaidClp != null) f[18] = amount(row.taxPaidClp, index, "taxPaidClp");
  } else {
    throw new Error(`DJ 1929 row ${index} operation: expected 13, 10 or 11`);
  }
  return f.join(";");
}

/**
 * The importer file: one line per row, each ending CRLF, 19 `;`-separated fields, no header, ASCII.
 * Never rounds (the caller does) and never trims. An empty row list throws: a declaration file
 * with no rows is never a file to hand the SII, so it is a caller bug, not an empty result.
 */
export function formatDj1929Csv(rows: readonly Dj1929CsvRow[]): string {
  if (rows.length === 0) throw new Error("DJ 1929 file: no rows");
  return rows.map((row, i) => `${line(row, i)}\r\n`).join("");
}

const AMOUNT = /^\d+$/;

function readText(value: string | undefined, index: number, field: string): string {
  const v = value ?? "";
  const where = `DJ 1929 file line ${index + 1} ${field}`;
  if (v === "") throw new Error(`${where}: empty`);
  if (v !== v.trim()) throw new Error(`${where}: leading or trailing space`);
  return v;
}

function readAmount(value: string | undefined, index: number, field: string): number {
  const v = value ?? "";
  if (!AMOUNT.test(v)) throw new Error(`DJ 1929 file line ${index + 1} ${field}: expected whole pesos, got "${v}"`);
  return Number(v);
}

function readOptionalText(value: string | undefined, index: number, field: string): string | null {
  return (value ?? "") === "" ? null : readText(value, index, field);
}

function readOptionalAmount(value: string | undefined, index: number, field: string): number | null {
  return (value ?? "") === "" ? null : readAmount(value, index, field);
}

function requireEmpty(f: readonly string[], fields: readonly number[], index: number): void {
  for (const i of fields) {
    if (f[i] !== "") throw new Error(`DJ 1929 file line ${index + 1} field ${i + 1}: expected empty, got "${f[i]}"`);
  }
}

/**
 * A broker's DJ 1929 importer file read back into rows: the exact layout `formatDj1929Csv` writes
 * (docs/dj1929-plan.md «Layout»). Strict: every line CRLF-terminated, 19 fields, relación `99`,
 * participación `000.00`, the fields the layout leaves empty empty, amounts whole pesos, printable
 * ASCII. Anything else throws naming the line: a broker's new layout must be read, not guessed.
 */
export function parseDj1929Csv(text: string): Dj1929CsvRow[] {
  if (text === "") throw new Error("DJ 1929 file: empty");
  if (!text.endsWith("\r\n")) throw new Error("DJ 1929 file: the last line does not end in CRLF");
  const lines = text.slice(0, -2).split("\r\n");
  return lines.map((l, index) => {
    if (!PRINTABLE_ASCII.test(l)) throw new Error(`DJ 1929 file line ${index + 1}: only printable ASCII is allowed (or a bare LF)`);
    const f = l.split(";");
    if (f.length !== FIELD_COUNT) throw new Error(`DJ 1929 file line ${index + 1}: expected ${FIELD_COUNT} fields, got ${f.length}`);
    const at = (i: number) => f[i] ?? "";
    if (at(7) !== "99") throw new Error(`DJ 1929 file line ${index + 1} relación: expected "99", got "${at(7)}"`);
    if (at(8) !== "000.00") throw new Error(`DJ 1929 file line ${index + 1} participación: expected "000.00", got "${at(8)}"`);
    const name = readText(at(2), index, "name");
    const operation = at(0);
    // An interest row's tax id is optional («que tuviera»); every other row names one.
    const taxId = operation === "11" ? readOptionalText(at(3), index, "taxId") : readText(at(3), index, "taxId");
    const country = readText(at(4), index, "country");
    if (!COUNTRY.test(country)) throw new Error(`DJ 1929 file line ${index + 1} country: expected ISO alpha-2, got "${country}"`);
    if (operation === "13") {
      if (taxId == null) throw new Error(`DJ 1929 file line ${index + 1} taxId: empty`);
      requireEmpty(f, [1, 5, 6, 11, 13, 14, 15, 16, 17, 18], index);
      return { operation: 13, name, taxId, country, valueDec31Clp: readAmount(at(9), index, "valueDec31Clp"), gainsClp: readAmount(at(10), index, "gainsClp"), lossesClp: readAmount(at(12), index, "lossesClp") };
    }
    if (operation === "10") {
      if (taxId == null) throw new Error(`DJ 1929 file line ${index + 1} taxId: empty`);
      requireEmpty(f, [1, 9, 11, 12, 13, 14, 15, 16, 17], index);
      return {
        operation: 10,
        name,
        taxId,
        country,
        domicile: readText(at(5), index, "domicile"),
        city: readText(at(6), index, "city"),
        dividendsClp: readAmount(at(10), index, "dividendsClp"),
        taxPaidClp: readAmount(at(18), index, "taxPaidClp"),
      };
    }
    if (operation === "11") {
      // Lenient where the SII leaves the field to the declarant: the address (asked only for
      // operations 5, 9, 10 and 21, yet a broker may print one) and the tax paid.
      requireEmpty(f, [1, 9, 11, 12, 13, 14, 15, 16, 17], index);
      return {
        operation: 11,
        name,
        taxId,
        country,
        domicile: readOptionalText(at(5), index, "domicile"),
        city: readOptionalText(at(6), index, "city"),
        interestClp: readAmount(at(10), index, "interestClp"),
        taxPaidClp: readOptionalAmount(at(18), index, "taxPaidClp"),
      };
    }
    throw new Error(`DJ 1929 file line ${index + 1} operation: expected 13, 10 or 11, got "${operation}"`);
  });
}
