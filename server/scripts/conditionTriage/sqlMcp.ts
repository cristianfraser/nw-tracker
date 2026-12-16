/**
 * The model's one database tool (docs/condition-triage-plan.md §1.4): a stdio MCP server with two
 * tools, `sql` (one read-only statement, at most 500 rows) and `schema` (a table's CREATE text), over
 * a synthetic reproduction only — a file named `repro-<n>.db` in `TRIAGE_REPRO_DIR`, opened
 * read-only (`readonly`, `fileMustExist`), never through `db.ts`. A statement runs only when
 * better-sqlite3 says it is read-only and returns rows; ATTACH, DETACH, PRAGMA and load_extension
 * are refused before it is prepared.
 *
 *   TRIAGE_REPRO_DIR=<dir> tsx scripts/conditionTriage/sqlMcp.ts
 *
 * Messages are newline-delimited JSON-RPC 2.0 (the MCP stdio transport); written by hand, so the
 * worker needs no MCP library.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";

const MAX_ROWS = 500;
const REPRO_NAME = /^repro-\d+\.db$/;
const FORBIDDEN = /\b(attach|detach|pragma|load_extension|vacuum)\b/i;

const TOOLS = [
  {
    name: "sql",
    description: `Runs one read-only SQL statement (SELECT / WITH / EXPLAIN) on the reproduction and returns at most ${MAX_ROWS} rows as JSON.`,
    inputSchema: {
      type: "object",
      properties: { database: { type: "string", description: "The reproduction's file name, repro-<n>.db" }, query: { type: "string" } },
      required: ["database", "query"],
    },
  },
  {
    name: "schema",
    description: "Returns the CREATE statement of a table (or view) of the reproduction.",
    inputSchema: {
      type: "object",
      properties: { database: { type: "string", description: "The reproduction's file name, repro-<n>.db" }, table: { type: "string" } },
      required: ["database", "table"],
    },
  },
];

const messageSchema = z
  .object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]).optional(), method: z.string(), params: z.unknown().optional() })
  .passthrough();
const callSchema = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }).passthrough();

type Reply = { jsonrpc: "2.0"; id: string | number; result?: unknown; error?: { code: number; message: string } };

/** The reproduction a call names, opened read-only; throws for any other file. */
function openRepro(dir: string, name: unknown): Database.Database {
  if (typeof name !== "string" || !REPRO_NAME.test(name)) throw new Error("database must be a reproduction file name, repro-<n>.db");
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) throw new Error(`no reproduction ${name}`);
  if (path.dirname(fs.realpathSync(file)) !== fs.realpathSync(dir)) throw new Error(`${name} is not in the reproduction folder`);
  return new Database(file, { readonly: true, fileMustExist: true });
}

/** One tool call's text answer; throws with the refusal. */
export function runTool(dir: string, name: string, args: Record<string, unknown>): string {
  if (name !== "sql" && name !== "schema") throw new Error(`unknown tool ${name}`);
  const dbi = openRepro(dir, args.database);
  try {
    if (name === "schema") {
      if (typeof args.table !== "string") throw new Error("table must be a string");
      const row = dbi.prepare(`SELECT sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')`).get(args.table) as { sql: string } | undefined; // sql-rows-ok: the reproduction's own catalogue
      if (row == null) throw new Error(`no table ${args.table}`);
      return row.sql;
    }
    const query = args.query;
    if (typeof query !== "string" || query.trim() === "") throw new Error("query must be a statement");
    if (FORBIDDEN.test(query)) throw new Error("ATTACH, DETACH, PRAGMA, VACUUM and load_extension are refused");
    const stmt = dbi.prepare(query);
    if (!stmt.readonly || !stmt.reader) throw new Error("only a read-only statement that returns rows runs");
    const rows: unknown[] = [];
    let truncated = false;
    for (const row of stmt.iterate()) {
      if (rows.length === MAX_ROWS) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
    return JSON.stringify({ rows, truncated });
  } finally {
    dbi.close();
  }
}

/** The answer to one JSON-RPC message (null for a notification). */
export function handleMessage(dir: string, line: string): Reply | null {
  const msg = parseJsonWith(messageSchema, line, "MCP message");
  if (msg.id === undefined) return null;
  const id = msg.id;
  switch (msg.method) {
    case "initialize": {
      const asked = z.object({ protocolVersion: z.string() }).passthrough().safeParse(msg.params);
      return {
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: asked.success ? asked.data.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "triage", version: "1" } },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call": {
      const call = callSchema.safeParse(msg.params);
      if (!call.success) return { jsonrpc: "2.0", id, error: { code: -32602, message: "invalid tool call" } };
      try {
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: runTool(dir, call.data.name, call.data.arguments ?? {}) }] } };
      } catch (err) {
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: (err as Error).message }], isError: true } };
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `method ${msg.method} not found` } };
  }
}

function main(): void {
  const dir = process.env.TRIAGE_REPRO_DIR;
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) throw new Error("sqlMcp: TRIAGE_REPRO_DIR must name the reproduction folder");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    let reply: Reply | null;
    try {
      reply = handleMessage(dir, line);
    } catch (err) {
      reply = { jsonrpc: "2.0", id: 0, error: { code: -32700, message: (err as Error).message } };
    }
    if (reply != null) process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href) main();
