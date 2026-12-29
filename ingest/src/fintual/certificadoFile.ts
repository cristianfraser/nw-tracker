/**
 * The certificado de transacciones as a file: read strictly, and installed at its one place without losing
 * what an earlier one stated.
 *
 * It prints a line per investment and day (more on a day with several movements), each with the cuotas held at
 * the end of the day. So it proves itself: every day's balance is the one before it plus the day's cuotas
 * ({@link readCertificadoFile} throws where it is not), which a cut, mixed or edited file fails.
 *
 * Several are kept (one per mail, one per hand drop): the installed one is the newest, with the days only an
 * older one states added ({@link installFintualCertificado}), whatever order they arrive in.
 */
import fs from "node:fs";
import path from "node:path";
import { parseDdMmYyToIso, type FundInvestment } from "nw-tracker-contracts";
import { apvRegimeOf } from "../brokers/fintualFundMail.js";
import { normCsvHeader, parseCsvWithQuotes } from "../formats/commaCsv.js";
import { ensureDir, writeFileAtomic } from "../paths.js";

const COLUMNS = {
  date: ["fecha"],
  id: ["id_inversión", "id_inversion"],
  name: ["nombre_inversión", "nombre_inversion"],
  fund: ["nombre_fondo"],
  serie: ["serie_fondo"],
  unitsIn: ["aporte_cuotas"],
  unitsOut: ["rescate_cuotas"],
  unitValue: ["valor_cuota"],
  unitsHeld: ["saldo_cuotas_final_dia"],
  clpIn: ["aporte_pesos_chilenos"],
  clpOut: ["rescate_pesos_chilenos"],
} as const;
type Column = keyof typeof COLUMNS;

/** What the cuotas of a day may be off by: they are printed to four decimals. */
const UNITS_TOLERANCE = 0.0002;

type Line = { cells: string[]; day: string; id: string; name: string; fund: string; serie: string; unitsNet: number; unitValue: number | null; unitsHeld: number };
export type CertificadoFile = { header: string[]; /** As printed, in the file's order. */ lines: Line[]; lastDay: string };

/** Chilean Numbers / Fintual CSV: thousands `.`, decimals `,`, optional `$`. */
export function parseFintualCertMoneyCell(raw: string | undefined): number | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const neg = s.includes("(") && s.includes(")");
  const t = s
    .replace(/^\ufeff/, "")
    .replace(/US\$/gi, "")
    .replace(/[$\sUF]/gi, "")
    .replace(/\./g, "")
    .replace(/,/g, ".")
    .replace(/[()]/g, "");
  const n = Number(t);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

const headerKeys = (cells: readonly string[]) => cells.map(normCsvHeader);

/** Whether the text is a certificado de transacciones, by its columns: its mail may carry other CSV files. */
export function isFintualCertificado(text: string): boolean {
  const keys = headerKeys(parseCsvWithQuotes(text.split(/\r?\n/, 1)[0] ?? "")[0] ?? []);
  return Object.values(COLUMNS).every((names) => names.some((n) => keys.includes(n)));
}

/** The file read whole; throws, naming the line, on anything that does not read or does not add up. */
export function readCertificadoFile(text: string): CertificadoFile {
  const [header, ...table] = parseCsvWithQuotes(text.replace(/^\ufeff/, ""));
  if (header === undefined) throw new Error("the file is empty");
  const keys = headerKeys(header);
  const at = Object.fromEntries(
    (Object.keys(COLUMNS) as Column[]).map((c) => {
      const i = keys.findIndex((k) => (COLUMNS[c] as readonly string[]).includes(k));
      if (i < 0) throw new Error(`it has no column «${COLUMNS[c][0]}»`);
      return [c, i];
    })
  ) as Record<Column, number>;
  const lines = table.map((cells, i): Line => {
    const bad = (what: string) => new Error(`line ${i + 2}: ${what}`);
    if (cells.length !== header.length) throw bad(`${cells.length} cells for ${header.length} columns`);
    const text = (c: Column) => (cells[at[c]] ?? "").trim();
    const number = (c: Column): number => {
      const n = text(c) === "" ? 0 : parseFintualCertMoneyCell(text(c));
      if (n == null) throw bad(`«${COLUMNS[c][0]}» is no number`);
      return n;
    };
    const day = parseDdMmYyToIso(text("date"));
    if (!day) throw bad("no date");
    if (text("id") === "" || text("name") === "" || text("fund") === "") throw bad("no investment or fund");
    if (text("unitsHeld") === "") throw bad("no balance of cuotas");
    // Not sent as money here, but a cell that does not read is a file that is not what it says.
    number("clpIn");
    number("clpOut");
    const unitValue = number("unitValue");
    return { cells, day, id: text("id"), name: text("name"), fund: text("fund"), serie: text("serie"), unitsNet: number("unitsIn") - number("unitsOut"), unitValue: unitValue > 0 ? unitValue : null, unitsHeld: number("unitsHeld") };
  });
  if (lines.length === 0) throw new Error("it has no lines");
  const file = { header, lines, lastDay: lines.map((l) => l.day).sort().at(-1)! };
  assertAddsUp(file);
  return file;
}

/** The lines of each investment's day, by «id|day». */
function byDay(lines: readonly Line[]): Map<string, Line[]> {
  const out = new Map<string, Line[]>();
  for (const l of lines) out.set(`${l.id}|${l.day}`, [...(out.get(`${l.id}|${l.day}`) ?? []), l]);
  return out;
}

/** Each investment's days in order, each with the day's lines. */
function investmentDays(lines: readonly Line[]): Map<string, { day: string; lines: Line[] }[]> {
  const out = new Map<string, { day: string; lines: Line[] }[]>();
  for (const of of byDay(lines).values()) out.set(of[0]!.id, [...(out.get(of[0]!.id) ?? []), { day: of[0]!.day, lines: of }]);
  for (const days of out.values()) days.sort((a, b) => (a.day < b.day ? -1 : 1));
  return out;
}

function assertAddsUp({ lines }: CertificadoFile): void {
  for (const [id, days] of investmentDays(lines)) {
    // A certificado asked for from a later day opens with what was held already.
    let held: number | null = null;
    for (const { day, lines: of } of days) {
      const stated = of[0]!.unitsHeld;
      if (of.some((l) => l.unitsHeld !== stated)) throw new Error(`investment ${id} has two balances on ${day}`);
      if (new Set(of.map((l) => l.unitValue)).size > 1) throw new Error(`investment ${id} has two valores cuota on ${day}`);
      const net = of.reduce((sum, l) => sum + l.unitsNet, 0);
      if (held != null && Math.abs(held + net - stated) > UNITS_TOLERANCE) throw new Error(`investment ${id}: the cuotas of ${day} are not those of the day before plus the day's movements`);
      held = stated;
    }
  }
}

/** What each investment's lines state of it, for the server to declare it and close its ledger. */
export function certificadoInvestments({ lines }: CertificadoFile): FundInvestment[] {
  return [...investmentDays(lines)].map(([id, days]) => {
    const all = days.flatMap((d) => d.lines);
    const last = days.at(-1)!;
    const name = last.lines[0]!.name;
    return {
      id,
      name,
      apv_regime: apvRegimeOf(name),
      holdings: [...new Map(all.map((l) => [`${l.fund}|${l.serie}`, { fund: l.fund, serie: l.serie }])).values()],
      last_day: last.day,
      units_balance: last.lines[0]!.unitsHeld,
      unit_values: days.flatMap(({ day, lines: of }): [string, number][] => (of[0]!.unitValue == null ? [] : [[day, of[0]!.unitValue]])),
    };
  });
}

const csvCell = (cell: string): string => (/[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell);

/**
 * The newer of the two (it covers a later day; of one day, it has more lines), with the investment days only the
 * other states added. Throws when both together do not add up: one of them is not what it says.
 */
function mergeCertificados(a: string, b: string): { text: string; kept: number } {
  const [fa, fb] = [readCertificadoFile(a), readCertificadoFile(b)];
  const ids = new Set(fa.lines.map((l) => l.id));
  // It prints no holder: this is the one sign of a certificado of somebody else that reached the mailbox.
  if (!fb.lines.some((l) => ids.has(l.id))) {
    throw new Error("it has no investment in common with the certificado on file, so one of the two may be another person's: they were not joined. If this one is yours, remove the one on file and import it again; if not, delete its mail");
  }
  const aIsNewer = fa.lastDay !== fb.lastDay ? fa.lastDay > fb.lastDay : fa.lines.length !== fb.lines.length ? fa.lines.length > fb.lines.length : a >= b;
  const [text, newer, older] = aIsNewer ? [a, fa, fb] : [b, fb, fa];
  const stated = byDay(newer.lines);
  const only = older.lines.filter((l) => !stated.has(`${l.id}|${l.day}`));
  if (only.length === 0) return { text, kept: 0 };
  if (headerKeys(older.header).join() !== headerKeys(newer.header).join()) throw new Error("the certificado on file has other columns, and only it states some days: they were not joined");
  const lines = [...newer.lines, ...only].sort((x, y) => (x.day === y.day ? 0 : x.day < y.day ? 1 : -1));
  const merged = `${[newer.header, ...lines.map((l) => l.cells)].map((cells) => cells.map(csvCell).join(",")).join("\n")}\n`;
  readCertificadoFile(merged);
  return { text: merged, kept: only.length };
}

export type CertificadoInstall = { lines: number; changed: boolean; /** Lines of the older file that only it states. */ kept: number };

/** Installs a certificado's text at `csvPath`, joined with the one there. Throws, changing nothing, on one that does not read. */
export function installFintualCertificado(csvPath: string, text: string): CertificadoInstall {
  const lines = readCertificadoFile(text).lines.length;
  const onFile = fs.existsSync(csvPath) ? fs.readFileSync(csvPath, "utf8") : null;
  const joined = onFile == null ? { text, kept: 0 } : mergeCertificados(onFile, text);
  const changed = joined.text !== onFile;
  if (changed) {
    ensureDir(path.dirname(csvPath));
    writeFileAtomic(csvPath, joined.text);
  }
  return { lines, changed, kept: joined.kept };
}
