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
  f[3] = text(row.taxId, index, "taxId");
  f[4] = text(row.country, index, "country");
  if (!COUNTRY.test(f[4])) throw new Error(`DJ 1929 row ${index} country: expected ISO alpha-2 like "US", got "${f[4]}"`);
  f[7] = "99";
  f[8] = "000.00";
  if (row.operation === 13) {
    f[9] = amount(row.valueDec31Clp, index, "valueDec31Clp");
    f[10] = amount(row.gainsClp, index, "gainsClp");
    f[12] = amount(row.lossesClp, index, "lossesClp");
  } else if (row.operation === 10) {
    f[5] = text(row.domicile, index, "domicile");
    f[6] = text(row.city, index, "city");
    f[10] = amount(row.dividendsClp, index, "dividendsClp");
    f[18] = amount(row.taxPaidClp, index, "taxPaidClp");
  } else {
    throw new Error(`DJ 1929 row ${index} operation: expected 13 or 10`);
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
