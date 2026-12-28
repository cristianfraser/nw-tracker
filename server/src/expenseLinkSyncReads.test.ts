import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { KINDS_THAT_MAY_SKIP_LINK_SYNC, TABLES_LINK_SYNC_NEVER_READS } from "./expenseLinkSync.js";
import { UNLOGGED_TABLES } from "./markInputTriggers.js";

/**
 * What the expense link sync can read and what the kinds that may skip it can write, for any data: read off
 * the code the sync and those handlers reach, declaration by declaration, whatever branch a fixture would take
 * (`ingestExpenseLinkSync.test.ts` runs the sync with the tables hidden). By module it could not be told: the
 * expense lines' module also attaches the receipts, in steps the sync does not run.
 */
const SRC = path.dirname(fileURLToPath(import.meta.url));

/** The top-level statement a node is in. */
function statementOf(node: ts.Node): ts.Node {
  let n = node;
  while (n.parent && !ts.isSourceFile(n.parent)) n = n.parent;
  return n;
}

class Declarations {
  private readonly program: ts.Program;
  private readonly checker: ts.TypeChecker;
  private readonly used = new Map<ts.Node, Set<ts.Node>>();

  constructor() {
    const root = path.dirname(SRC);
    const read = ts.readConfigFile(path.join(root, "tsconfig.json"), (f) => ts.sys.readFile(f));
    const config = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
    this.program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
    this.checker = this.program.getTypeChecker();
  }

  /** The value of `name` declared at the top of `file`. */
  named(file: string, name: string): ts.Node {
    const source = this.program.getSourceFile(path.join(SRC, file));
    for (const s of source?.statements ?? []) {
      const names = ts.isVariableStatement(s) ? s.declarationList.declarations.map((d) => d.name.getText()) : ts.isFunctionDeclaration(s) ? [s.name?.text] : [];
      if (names.includes(name)) return s;
    }
    throw new Error(`${file} declares no ${name}`);
  }

  /** The handler of an ingest kind, as `HANDLERS` holds it. */
  handler(kind: string): ts.Node {
    let found: ts.Node | null = null;
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAssignment(n) && ts.isStringLiteral(n.name) && n.name.text === kind) found = n;
      else ts.forEachChild(n, visit);
    };
    visit(this.named("ingestHandlers.ts", "HANDLERS"));
    if (!found) throw new Error(`HANDLERS has no ${kind}`);
    return found;
  }

  private usedBy(node: ts.Node): Set<ts.Node> {
    const known = this.used.get(node);
    if (known) return known;
    const out = new Set<ts.Node>();
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n)) return;
      if (ts.isIdentifier(n)) {
        let symbol = ts.isShorthandPropertyAssignment(n.parent) ? this.checker.getShorthandAssignmentValueSymbol(n.parent) : this.checker.getSymbolAtLocation(n);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
        for (const d of symbol?.declarations ?? []) {
          const file = d.getSourceFile();
          if (file === node.getSourceFile() && d.pos >= node.pos && d.end <= node.end) continue;
          if (!file.isDeclarationFile && file.fileName.startsWith(SRC)) out.add(statementOf(d));
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    this.used.set(node, out);
    return out;
  }

  /** `root` and every top-level statement it reaches, not going into the ones `stopAt` names. */
  reachedFrom(root: ts.Node, stopAt: (n: ts.Node) => boolean = () => false): Set<ts.Node> {
    const seen = new Set([root]);
    for (const node of seen) for (const next of this.usedBy(node)) if (!stopAt(next)) seen.add(next);
    return seen;
  }

  /** The handler of each writing route, by its method and path. */
  writingRoutes(): Map<string, ts.Node> {
    const out = new Map<string, ts.Node>();
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && /^app\.(post|put|patch|delete)$/.test(n.expression.getText())) out.set(`${n.expression.getText()} ${n.arguments[0]?.getText()}`, n);
      else ts.forEachChild(n, visit);
    };
    for (const f of this.program.getSourceFiles()) if (f.fileName.startsWith(path.join(SRC, "routes")) && !f.fileName.endsWith(".test.ts")) visit(f);
    return out;
  }
}

/** The cache registry's lists of table names, which no statement is built from. */
const NAMES_TABLES_ONLY = "cacheFamilies.ts";

const naming = (nodes: Iterable<ts.Node>, table: string): string[] => {
  const word = new RegExp(`\\b${table}\\b`);
  return [...nodes].filter((n) => path.basename(n.getSourceFile().fileName) !== NAMES_TABLES_ONLY && word.test(n.getText())).map((n) => `${table}: ${path.relative(SRC, n.getSourceFile().fileName)}`);
};

const matching = (nodes: Iterable<ts.Node>, statement: string): Set<string> => {
  const re = new RegExp(`\\b(?:${statement})\\s+["\`]?([a-z_0-9]+)`, "g");
  return new Set([...nodes].flatMap((n) => [...n.getText().matchAll(re)].flatMap((m) => m[1] ?? [])));
};

describe("what the expense link sync reads", () => {
  let code: Declarations;
  let sync: Set<ts.Node>;
  beforeAll(() => {
    code = new Declarations();
    sync = code.reachedFrom(code.named("expenseAssignmentWrites.ts", "syncExpenseLinksNow"));
  }, 120_000);

  it("reaches no code that names a table listed as never read", () => {
    // The check sees reads, also those of a step held in a constant and of a table named by a constant.
    for (const read of ["cc_statement_lines", "movements", "flow_notes"]) expect(naming(sync, read)).not.toEqual([]);
    expect([...TABLES_LINK_SYNC_NEVER_READS].flatMap((t) => naming(sync, t))).toEqual([]);
  });

  it("no view reads a listed table and no trigger but the change log's touches one", () => {
    const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('trigger', 'view') AND name NOT LIKE 'write_log_%'`).all() as {
      type: string;
      name: string;
      tbl_name: string;
      sql: string;
    }[];
    expect(rows.length).toBeGreaterThan(0);
    const touching = [...TABLES_LINK_SYNC_NEVER_READS].flatMap((t) => rows.filter((r) => r.tbl_name === t || new RegExp(`\\b${t}\\b`).test(r.sql)).map((r) => `${t}: ${r.name}`));
    expect(touching).toEqual([]);
  });

  it("a route or a server task that writes what the sync pairs asks for it", () => {
    const paired = new Set(["movements", "movement_mirror_pair_rejections", "loan_payments", "cc_expense_generic_unique_merchants", "vendor_catalog"]);
    const asks = (n: ts.Node) => /\b(?:requestExpenseLinkSync|movementWrite|linkSyncingWrite|withCardLineSession|withSync|inTaskTransaction)\(/.test(n.getText());
    // The conditions' families write only to measure, rolled back.
    const apart = (n: ts.Node) => n.getSourceFile().fileName.includes("/conditionTriage/families/");
    const silent = (root: ts.Node) => (asks(root) ? [] : [...matching(code.reachedFrom(root, (n) => asks(n) || apart(n)), "INTO|UPDATE|DELETE FROM")].filter((t) => paired.has(t)));
    const roots = [...code.writingRoutes(), ["server tasks", code.named("ingestTasks.ts", "INGEST_TASKS")] as const];
    expect(roots.length).toBeGreaterThan(100);
    expect(roots.flatMap(([name, root]) => silent(root).map((t) => `${name}: ${t}`))).toEqual([]);
    // The check sees a write: the conversion of a pair, which leaves the asking to its callers.
    expect(silent(code.named("movementMirrorConvert.ts", "convertMirrorPairs"))).toContain("movements");
  }, 60_000);

  it("a kind that may skip it writes no unlogged table it reads, but its own conditions", () => {
    const readBySync = matching(sync, "FROM|JOIN");
    const unlogged = new Set(UNLOGGED_TABLES);
    // The sync raises and resolves its conditions by their own keys; the log itself is pruned by age alone.
    const apart = new Set(["app_messages", "condition_facts", "mark_input_changes"]);
    const both = [...KINDS_THAT_MAY_SKIP_LINK_SYNC].flatMap((kind) =>
      [...matching(code.reachedFrom(code.handler(kind)), "INTO|UPDATE|DELETE FROM")]
        .filter((t) => unlogged.has(t) && readBySync.has(t) && !apart.has(t))
        .map((t) => `${kind}: ${t}`)
    );
    // A receipt's claim on a card payment only follows its flow into another (`mergeFlowInto`), which writes logged tables too: no skip.
    expect(both).toEqual(["store.receipt: card_payment_receipt_claims"]);
    // The check sees such writes: a lender's readings are unlogged, and the sync's conditions read them.
    expect([...matching(code.reachedFrom(code.handler("mortgage.lender_statement")), "INTO|UPDATE|DELETE FROM")].filter((t) => unlogged.has(t) && readBySync.has(t))).toContain("mortgage_lender_readings");
  });
});
