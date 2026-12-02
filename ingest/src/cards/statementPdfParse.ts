import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cardStatementKind, type CardStatementPdfIssuer, type FeederParseResult } from "nw-tracker-contracts";
import { resolveRepoRoot } from "../paths.js";
import { canonicalStatementsPayload, readParsedStatementsCsv } from "./parsedStatements.js";
import { parseReconciliationPath, withheldStatementProblems } from "./parseReconciliation.js";

/** One statement's parse (qpdf repair included); well within the server's wait for this format. A scan is not read. */
const PARSE_TIMEOUT_MS = 140_000;

/**
 * One uploaded card statement PDF → `card.statement` canonical statements (`POST /parse/card_statement.pdf`):
 * the card statement parser (`ingest/python/parse-cc-statement-pdfs.py`) run on a directory
 * holding only this file, its merged CSV converted to canonical statements as the corpus is. The
 * issuer is the uploading account's (`CC_PARSE_ISSUER`), never read from the PDF's text; a request
 * without one is refused. The parser's per-PDF cache
 * is the corpus's own (keyed by the PDF's bytes), so a statement already in the corpus parses
 * from cache. A parse that fails, reads no line, or does not add up to what the statement prints
 * (withheld by the parser) is `unreadable`.
 */
export async function parseCardStatementPdf(
  content: Buffer,
  filename: string,
  opts: { issuer?: CardStatementPdfIssuer }
): Promise<FeederParseResult> {
  const issuer = opts.issuer;
  if (!issuer) throw new Error("a card statement PDF is parsed for its account's issuer, and the request names none");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-cc-pdf-"));
  try {
    const name = path.basename(filename).toLowerCase().endsWith(".pdf") ? path.basename(filename) : `${path.basename(filename)}.pdf`;
    fs.writeFileSync(path.join(dir, name), content);
    const outCsv = path.join(dir, "parsed.csv");
    const pythonDir = path.join(resolveRepoRoot(), "ingest", "python");
    const { code, output } = await new Promise<{ code: number; output: string }>((resolve) => {
      const child = spawn("python3", [path.join(pythonDir, "parse-cc-statement-pdfs.py")], {
        cwd: resolveRepoRoot(),
        env: {
          ...process.env,
          PYTHONPATH: path.join(pythonDir, ".pdf_deps"),
          CFRASER_PDFS_DIR: dir,
          CC_PARSE_OUTPUT_CSV: outCsv,
          CC_PARSE_ISSUER: issuer,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: string[] = [];
      child.stdout.on("data", (b: Buffer) => chunks.push(b.toString("utf8")));
      child.stderr.on("data", (b: Buffer) => chunks.push(b.toString("utf8")));
      const timer = setTimeout(() => child.kill("SIGTERM"), PARSE_TIMEOUT_MS);
      child.on("error", (err) => chunks.push(err.message));
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve({ code: exitCode ?? 1, output: chunks.join("") });
      });
    });
    if (code !== 0) throw new Error(output.trim().split("\n").slice(-5).join("\n") || `the parser exited ${code}`);
    const withheld = withheldStatementProblems(parseReconciliationPath(outCsv));
    if (withheld.length > 0) throw new Error(withheld.join("\n"));
    const csv = readParsedStatementsCsv(outCsv);
    if (!csv) throw new Error("the parser read no statement line from this PDF");
    return {
      kind: cardStatementKind.kind,
      schema_version: cardStatementKind.schema_version,
      payload: canonicalStatementsPayload(csv),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
