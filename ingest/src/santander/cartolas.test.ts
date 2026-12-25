import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bankAccountForeignStatementsKind } from "nw-tracker-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCheckingCartolas, readCuentaVistaCartolas, readForeignCheckingCartolas, statementFromParsedCartola, statementsByAccount, statementsTheContractTakes } from "./cartolas.js";

function entry(file: string, status: "ok" | "error", error: string | null = null) {
  return {
    source_file: file,
    period_month: status === "ok" ? "2036-01" : "",
    period_from: status === "ok" ? "2035-12-31" : null,
    period_to: status === "ok" ? "2036-01-31" : null,
    saldo_inicial_clp: status === "ok" ? 1_000 : null,
    saldo_final_clp: status === "ok" ? 1_500 : null,
    cartola_no: null,
    movements:
      status === "ok"
        ? [{ occurred_on: "2036-01-10", amount_clp: 500, branch: "Centro", description: "Abono de prueba", document_no: "" }]
        : [],
    parse_status: status,
    parse_error: error,
    extractor: "pdftotext",
  };
}

describe("cartola PDF batch", () => {
  let root: string;
  const savedDir = process.env.CFRASER_CSV_DIR;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-cartolas-"));
    fs.mkdirSync(path.join(root, "xlsx"));
    process.env.CFRASER_CSV_DIR = root;
    fs.writeFileSync(
      path.join(root, "checking-cartolas-from-pdf.json"),
      JSON.stringify({
        generated_at: "2036-02-01T00:00:00Z",
        pdfs_dir: root,
        cartolas: [
          entry("a.pdf", "ok"),
          entry("b.pdf", "error", "b.pdf: row «02/01 Centro …»: nothing in the SUCURSAL column"),
          entry("c.pdf", "ok"),
        ],
      })
    );
  });

  afterEach(() => {
    if (savedDir === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = savedDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("sends the readable cartolas and names the unreadable one", () => {
    const read = readCheckingCartolas({
      dir: path.join(root, "xlsx"),
      pdf: true,
      skipPdfParse: false,
      runParser: () => ({ ok: true }),
    });
    expect(read.statements.map((s) => s.document)).toEqual(["a.pdf", "c.pdf"]);
    expect(read.unreadable).toEqual([
      { document: "b.pdf", error: "b.pdf: row «02/01 Centro …»: nothing in the SUCURSAL column" },
    ]);

  });

  it("reads the foreign-currency account's cartolas by account, a wire's row with its order number", () => {
    const row = (amount: number, description: string) => ({ amount, branch: "Centro", description, document_no: "" });
    const foreign = (source_file: string, parse_status: string, days: unknown[]) => ({
      source_file, account_number: "990000000033", cartola_no: "1", period_from: "2035-12-31", period_to: "2036-01-31",
      opening_balance: 0, closing_balance: 0, days, parse_status, parse_error: parse_status === "ok" ? null : "a commission",
    });
    const days = [
      { dates: ["2036-01-10"], closing_balance: 50.25, movements: [row(50.25, "Rec Or de Pago 000000000042")] },
      { dates: ["2036-01-11"], closing_balance: 0, movements: [row(-50.25, "Giro de prueba")] },
    ];
    fs.writeFileSync(
      path.join(root, "foreign-checking-cartolas-from-pdf.json"),
      JSON.stringify({ generated_at: "2036-02-01T00:00:00Z", pdfs_dir: root, cartolas: [foreign("me.pdf", "ok", days), foreign("me 2.pdf", "error", []), foreign("old.pdf", "ok", days)] })
    );
    const calls: unknown[] = [];
    const runParser = (...args: unknown[]) => (calls.push(args), { ok: true as const });
    const read = readForeignCheckingCartolas({ skipPdfParse: false, onlyPdf: ["me.pdf", "me 2.pdf"], runParser });
    expect(calls).toEqual([["parse-checking-cartola-pdfs.py", ["me.pdf", "me 2.pdf"], ["--foreign"]]]);
    expect(read.unreadable).toEqual([{ document: "me 2.pdf", error: "a commission" }]);
    const statements = read.byNumber.get("990000000033")!;
    expect(statements.map((s) => s.document)).toEqual(["me.pdf"]);
    expect(statements[0]!.days.flatMap((d) => d.movements.map((m) => m.wire_reference))).toEqual(["000000000042", null]);
    bankAccountForeignStatementsKind.payload.parse({ account: { issuer: "santander", number: "990000000033" }, statements });
  });

  it("a parser that did not finish sends nothing of its PDFs, whatever JSON a previous run left", () => {
    const failed = () => ({ ok: false as const, error: "parse-checking-cartola-pdfs.py exited 2: PyMuPDF is required" });
    const checking = readCheckingCartolas({ dir: path.join(root, "xlsx"), pdf: true, skipPdfParse: false, runParser: failed });
    expect(checking.statements).toEqual([]);
    expect(checking.unreadable).toEqual([
      { document: "pdf", error: "parse-checking-cartola-pdfs.py exited 2: PyMuPDF is required" },
    ]);

    fs.writeFileSync(
      path.join(root, "cuenta-vista-cartolas-from-pdf.json"),
      JSON.stringify({ generated_at: "2036-02-01", pdfs_dir: root, cartolas: [entry("v.pdf", "ok")] })
    );
    const vista = readCuentaVistaCartolas({ skipPdfParse: false, runParser: () => ({ ok: false, error: "crashed" }) });
    expect(vista.statements).toEqual([]);
    expect(vista.unreadable).toEqual([{ document: "cuenta-vista-pdf", error: "crashed" }]);
  });
});

describe("statements the contract takes", () => {
  const statement = (document: string, description: string) =>
    statementFromParsedCartola({
      source_file: document,
      period_month: "2036-01",
      period_from: "2035-12-31",
      period_to: "2036-01-31",
      saldo_inicial_clp: 1_000,
      saldo_final_clp: 1_500,
      movements: [{ occurred_on: "2036-01-10", amount_clp: 500, branch: "Centro", description, document_no: "" }],
      skipped: [],
      notes: [],
    });

  it("sends the statements in the shared reading and names a document with a cell outside it as unreadable", () => {
    const read = statementsTheContractTakes({
      statements: [statement("a.pdf", "Abono de prueba"), statement("b.pdf", "Abono  de prueba")],
      accountNumbers: new Map(),
      unreadable: [],
    });
    expect(read.statements.map((s) => s.document)).toEqual(["a.pdf"]);
    expect(read.unreadable).toHaveLength(1);
    expect(read.unreadable[0]!.document).toBe("b.pdf");
    expect(read.unreadable[0]!.error).toMatch(/^movements\.0\.description «Abono  de prueba»: not in the shared cartola reading/);
  });
});

describe("statements by account", () => {
  const statement = (document: string, date: string) =>
    statementFromParsedCartola({
      source_file: document,
      period_month: "2036-01",
      period_from: "2035-12-31",
      period_to: "2036-01-31",
      saldo_inicial_clp: 1_000,
      saldo_final_clp: 1_500,
      movements: [{ occurred_on: date, amount_clp: 500, branch: "Centro", description: "Abono de prueba", document_no: "" }],
      skipped: [],
      notes: [],
    });
  const documents = (read: Parameters<typeof statementsByAccount>[0]) => statementsByAccount(read).map((g) => [g.number, g.statements.map((s) => s.document)]);

  it("sends each number on its own, the account used last first, and one that prints none apart", () => {
    const statements = [statement("a.pdf", "2036-01-05"), statement("b.pdf", "2036-01-20"), statement("c.xlsx", "2036-01-01")];
    const accountNumbers = new Map([["a.pdf", "990000000011"], ["b.pdf", "990000000022"]]);
    expect(documents({ statements, accountNumbers, unreadable: [] })).toEqual([
      ["990000000022", ["b.pdf"]],
      ["990000000011", ["a.pdf"]],
      [undefined, ["c.xlsx"]],
    ]);
  });

  it("gives a statement that prints no number the only account there is", () => {
    const statements = [statement("a.pdf", "2036-01-05"), statement("c.xlsx", "2036-01-01")];
    expect(documents({ statements, accountNumbers: new Map([["a.pdf", "990000000011"]]), unreadable: [] })).toEqual([["990000000011", ["a.pdf", "c.xlsx"]]]);
  });
});
