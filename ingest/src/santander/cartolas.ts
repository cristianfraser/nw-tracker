import { isPdfFileName } from "nw-tracker-contracts/formats/pdfFileName";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  bankAccountStatementSchema,
  bankStatementSkippedRowSchema,
  parsedCartolaPdfFileSchema,
  parsedForeignCartolaPdfFileSchema,
  type BankAccountStatement,
  type ForeignBankStatement,
  type ParsedCartolaPdfEntry,
  type ParsedForeignCartolaPdfEntry,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { resolveCfraserDir, resolveRepoRoot } from "../paths.js";
import { ingestPython, pythonDir } from "../pythonEnv.js";
import {
  listCheckingCartolaXlsxFiles,
  parseCheckingCartolaFile,
  type ParsedCheckingCartola,
} from "./checkingCartolaXlsx.js";
import type { CartolaAccountKey } from "./cartolaPending.js";
import { INCOMING_WIRE_OBSERVATION } from "./checkingUsdFeed.js";

/**
 * Santander's monthly cartolas → `bank_account.statements`: the cuenta corriente's from its xlsx
 * (`cfraser/excels/cuenta corriente/`) and PDFs (`cfraser/cartolas-cuenta-corriente/`), the cuenta
 * vista's from its PDFs (`cfraser/cartolas-cuenta-vista/`); and those of the foreign-currency cuenta
 * corriente (`cfraser/cartolas-cuenta-corriente-me/`) → `bank_account.foreign_statements`. The PDFs are read by the Python parsers
 * (`ingest/python/parse-checking-cartola-pdfs.py`, `parse-cuenta-vista-cartola-pdfs.py`), which
 * write their result as JSON in `cfraser/`. A cartola that does not parse fails only itself: the
 * parser writes its reason beside the others and exits 0, the readable ones are sent, and the
 * unreadable one is sent as unreadable (the server's import log names it) and reported as a step
 * problem. A parser that exits non-zero did not finish: nothing of that account's PDFs is sent.
 */

export type StatementsRead = {
  statements: BankAccountStatement[];
  /** The account number each document prints, by document; none for an xlsx or a reading stored before it was kept. */
  accountNumbers: Map<string, string>;
  unreadable: { document: string; error: string }[];
};

/**
 * One PDF cartola as the Python parsers write it. `parse_status` `skipped`: the parser left the PDF
 * out on purpose (a cartola of another account). The contract leaves a skipped row's keys open.
 */
type CartolaPdfEntry = ParsedCartolaPdfEntry;

export function statementFromParsedCartola(c: ParsedCheckingCartola): BankAccountStatement {
  return {
    document: c.source_file,
    period_month: c.period_month,
    period_from: c.period_from,
    period_to: c.period_to,
    opening_balance: c.saldo_inicial_clp,
    closing_balance: c.saldo_final_clp,
    month_closing_balances: c.month_saldo_final_clp ?? null,
    movements: c.movements.map((m) => ({
      date: m.occurred_on,
      branch: m.branch,
      description: m.description,
      document_no: m.document_no,
      amount: m.amount_clp,
    })),
    skipped_rows: c.skipped,
    notes: c.notes,
  };
}

function statementFromPdfEntry(e: CartolaPdfEntry): BankAccountStatement {
  if (!e.period_month) throw new Error(e.parse_error ?? `PDF not parsed: ${e.source_file}`);
  return statementFromParsedCartola({
    source_file: e.source_file,
    period_month: e.period_month,
    period_from: e.period_from,
    period_to: e.period_to,
    saldo_inicial_clp: e.saldo_inicial_clp,
    saldo_final_clp: e.saldo_final_clp,
    month_saldo_final_clp: e.month_saldo_final_clp ?? undefined,
    movements: e.movements,
    skipped: (e.skipped ?? []).map((row) => bankStatementSkippedRowSchema.parse(row)),
    notes: [],
  });
}

function envDir(name: string, fallback: string): string {
  const v = process.env[name]?.trim();
  return v ? path.resolve(v) : fallback;
}

export function checkingCartolaXlsxDir(): string {
  return envDir("CFRASER_CHECKING_CARTOLAS_DIR", path.join(resolveCfraserDir(), "excels", "cuenta corriente"));
}

/** The folder of each account's cartola PDFs, and the env variable that moves it (the parsers read the same). */
const PDF_DIRS: Record<CartolaAccountKey, { env: string; folder: string }> = {
  checking: { env: "CFRASER_CHECKING_CARTOLA_PDFS_DIR", folder: "cartolas-cuenta-corriente" },
  "foreign-checking": { env: "CFRASER_FOREIGN_CHECKING_CARTOLA_PDFS_DIR", folder: "cartolas-cuenta-corriente-me" },
  "cuenta-vista": { env: "CFRASER_CUENTA_VISTA_PDFS_DIR", folder: "cartolas-cuenta-vista" },
};

/** The folder the PDF parser of the account reads (its env override, as the parser reads it). */
export function cartolaPdfDir(account: CartolaAccountKey): string {
  return envDir(PDF_DIRS[account].env, path.join(resolveCfraserDir(), PDF_DIRS[account].folder));
}

/** The PDFs a full scan asks the account's parser for: every `*.pdf` in its folder (basenames). */
export function listCartolaPdfs(account: CartolaAccountKey): string[] {
  const dir = cartolaPdfDir(account);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => isPdfFileName(f) && fs.statSync(path.join(dir, f)).isFile()).sort();
}

/** A parser run: finished (its JSON holds every cartola's status), or the reason it did not. */
export type ParserRun = { ok: true } | { ok: false; error: string };

export type ParserRunner = (script: string, only: readonly string[] | undefined, flags?: readonly string[]) => ParserRun;

/** Run one of the Python cartola parsers; its stderr is echoed, and its last line names a failure. */
function runPythonParser(script: string, only: readonly string[] | undefined, flags: readonly string[] = []): ParserRun {
  const args = [path.join(pythonDir(), script), ...flags];
  if (only?.length) args.push(`--only=${only.join(",")}`);
  const r = spawnSync(ingestPython(), args, {
    cwd: resolveRepoRoot(),
    stdio: ["ignore", "inherit", "pipe"],
    encoding: "utf8",
  });
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status === 0) return { ok: true };
  const last = (r.stderr ?? "").trim().split("\n").pop()?.trim();
  const how = r.error ? r.error.message : r.status === null ? `killed by ${r.signal}` : `exited ${r.status}`;
  return { ok: false, error: `${script} ${how}${last ? `: ${last}` : ""}` };
}

function readPdfJson(file: string): CartolaPdfEntry[] {
  return parseJsonWith(parsedCartolaPdfFileSchema, fs.readFileSync(file, "utf8"), `parsed cartola file ${file}`).cartolas;
}

function collectPdfEntries(entries: readonly CartolaPdfEntry[], only: readonly string[] | undefined, out: StatementsRead): void {
  const filter = only != null ? new Set(only) : null;
  for (const e of entries) {
    if (filter && !filter.has(e.source_file)) continue;
    if (e.parse_status === "skipped") {
      console.warn(`  skip pdf:${e.source_file}: ${e.parse_error ?? "skipped"}`);
      continue;
    }
    if (e.parse_status !== "ok") {
      out.unreadable.push({ document: e.source_file, error: e.parse_error ?? `PDF ${e.parse_status}` });
      continue;
    }
    try {
      out.statements.push(statementFromPdfEntry(e));
      if (e.account_number) out.accountNumbers.set(e.source_file, e.account_number);
    } catch (err) {
      out.unreadable.push({ document: e.source_file, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/**
 * The cuenta corriente's cartolas: the xlsx, then the PDFs (the server imports each account's
 * cartolas oldest month first, whatever the order). `onlyXlsx` / `onlyPdf`: the documents to read
 * of that format — an empty list reads none; absent reads every one.
 */
export function readCheckingCartolas(opts: {
  dir?: string;
  pdf: boolean;
  skipPdfParse: boolean;
  onlyXlsx?: readonly string[];
  onlyPdf?: readonly string[];
  runParser?: ParserRunner;
}): StatementsRead {
  const out: StatementsRead = { statements: [], accountNumbers: new Map(), unreadable: [] };
  // A list given (even empty) names the documents to read; none given reads every one.
  const xlsxFilter = opts.onlyXlsx != null ? new Set(opts.onlyXlsx) : null;
  for (const file of listCheckingCartolaXlsxFiles(opts.dir ?? checkingCartolaXlsxDir())) {
    const base = path.basename(file);
    if (xlsxFilter && !xlsxFilter.has(base)) continue;
    try {
      out.statements.push(statementFromParsedCartola(parseCheckingCartolaFile(file)));
    } catch (err) {
      out.unreadable.push({ document: base, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!opts.pdf || (opts.onlyPdf != null && opts.onlyPdf.length === 0)) return out;
  if (!opts.skipPdfParse) {
    const run = (opts.runParser ?? runPythonParser)("parse-checking-cartola-pdfs.py", opts.onlyPdf);
    if (!run.ok) {
      out.unreadable.push({ document: "pdf", error: run.error });
      return out;
    }
  }
  collectPdfEntries(readPdfJson(path.join(resolveCfraserDir(), "checking-cartolas-from-pdf.json")), opts.onlyPdf, out);
  return out;
}

/** The cuenta vista's cartolas (PDFs only). */
export function readCuentaVistaCartolas(opts: {
  skipPdfParse: boolean;
  onlyPdf?: readonly string[];
  runParser?: ParserRunner;
}): StatementsRead {
  const out: StatementsRead = { statements: [], accountNumbers: new Map(), unreadable: [] };
  if (opts.onlyPdf != null && opts.onlyPdf.length === 0) return out;
  const json = path.join(resolveCfraserDir(), "cuenta-vista-cartolas-from-pdf.json");
  if (!opts.skipPdfParse) {
    const run = (opts.runParser ?? runPythonParser)("parse-cuenta-vista-cartola-pdfs.py", opts.onlyPdf);
    if (!run.ok) {
      out.unreadable.push({ document: "cuenta-vista-pdf", error: run.error });
      return out;
    }
  }
  collectPdfEntries(readPdfJson(json), opts.onlyPdf, out);
  return out;
}

export type ForeignStatementsRead = {
  /** By the number of the account they print, which the parser requires. */
  byNumber: Map<string, ForeignBankStatement[]>;
  unreadable: { document: string; error: string }[];
};

function foreignStatementFromPdfEntry(e: ParsedForeignCartolaPdfEntry): ForeignBankStatement {
  if (e.period_from == null || e.period_to == null || e.opening_balance == null || e.closing_balance == null) {
    throw new Error(`${e.source_file}: read as ok with no period or balances`);
  }
  return {
    document: e.source_file,
    period_from: e.period_from,
    period_to: e.period_to,
    opening_balance: e.opening_balance,
    closing_balance: e.closing_balance,
    days: e.days.map((d) => ({
      dates: d.dates,
      closing_balance: d.closing_balance,
      movements: d.movements.map((m) => ({
        branch: m.branch,
        description: m.description,
        document_no: m.document_no,
        amount: m.amount,
        wire_reference: m.amount > 0 ? (INCOMING_WIRE_OBSERVATION.exec(m.description)?.[1] ?? null) : null,
      })),
    })),
  };
}

/** The foreign-currency cuenta corriente's cartolas (PDFs only). */
export function readForeignCheckingCartolas(opts: {
  skipPdfParse: boolean;
  onlyPdf?: readonly string[];
  runParser?: ParserRunner;
}): ForeignStatementsRead {
  const out: ForeignStatementsRead = { byNumber: new Map(), unreadable: [] };
  if (opts.onlyPdf != null && opts.onlyPdf.length === 0) return out;
  if (!opts.skipPdfParse) {
    const run = (opts.runParser ?? runPythonParser)("parse-checking-cartola-pdfs.py", opts.onlyPdf, ["--foreign"]);
    if (!run.ok) {
      out.unreadable.push({ document: "foreign-checking-pdf", error: run.error });
      return out;
    }
  }
  const json = path.join(resolveCfraserDir(), "foreign-checking-cartolas-from-pdf.json");
  // No PDF in the folder: the parser writes no file.
  if (!fs.existsSync(json)) return out;
  const only = opts.onlyPdf != null ? new Set(opts.onlyPdf) : null;
  for (const e of parseJsonWith(parsedForeignCartolaPdfFileSchema, fs.readFileSync(json, "utf8"), `parsed cartola file ${json}`).cartolas) {
    if (only && !only.has(e.source_file)) continue;
    if (e.parse_status !== "ok" || e.account_number == null) {
      out.unreadable.push({ document: e.source_file, error: e.parse_error ?? `PDF ${e.parse_status}` });
      continue;
    }
    out.byNumber.set(e.account_number, [...(out.byNumber.get(e.account_number) ?? []), foreignStatementFromPdfEntry(e)]);
  }
  return out;
}

/**
 * The statements the contract takes, the others unreadable with the field and cell that fail
 * (a cell not in the shared reading, `cartolaText`: an older parser's JSON under
 * `--skip-pdf-parse`, a reader that skipped it): one bad document is named and stays pending,
 * the others are sent.
 */
export function statementsTheContractTakes(read: StatementsRead): StatementsRead {
  const out: StatementsRead = { statements: [], accountNumbers: read.accountNumbers, unreadable: [...read.unreadable] };
  for (const s of read.statements) {
    const parsed = bankAccountStatementSchema.safeParse(s);
    if (parsed.success) {
      out.statements.push(parsed.data);
      continue;
    }
    const issue = parsed.error.issues[0]!;
    const at = issue.path.join(".");
    const cell = issue.path.reduce<unknown>((v, k) => (v as Record<string | number, unknown> | undefined)?.[k as string | number], s);
    out.unreadable.push({ document: s.document, error: `${at}${typeof cell === "string" ? ` «${cell}»` : ""}: ${issue.message}` });
  }
  return out;
}

/**
 * The statements by the account they are of, one send each. Those that print no number go with the
 * only numbered account, or on their own. The account used last comes first: on an empty database
 * the first one created is the one the app takes as the main account of its kind.
 */
export function statementsByAccount(read: StatementsRead): { number: string | undefined; statements: BankAccountStatement[] }[] {
  const groups = new Map<string | undefined, BankAccountStatement[]>();
  const numbers = new Set(read.accountNumbers.values());
  const only = numbers.size === 1 ? [...numbers][0] : undefined;
  for (const s of read.statements) {
    const number = read.accountNumbers.get(s.document) ?? only;
    groups.set(number, [...(groups.get(number) ?? []), s]);
  }
  const lastUsed = (statements: readonly BankAccountStatement[]) => statements.flatMap((s) => s.movements.map((m) => m.date)).reduce((a, b) => (a > b ? a : b), "");
  return [...groups].map(([number, statements]) => ({ number, statements })).sort((a, b) => lastUsed(b.statements).localeCompare(lastUsed(a.statements)));
}
