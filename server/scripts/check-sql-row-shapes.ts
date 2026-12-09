/**
 * Holds every static SQL statement's result columns to the row type its result is cast to
 * (docs/verification-layers-plan.md W3.1).
 *
 * `db.prepare(sql).get(…) as Row` is a cast the compiler cannot check: a key the type names and
 * the statement does not select reads `undefined` at runtime. This script finds each
 * `prepare(<sql>).get|all|iterate(…) as <type>` in `server/src` (tests excluded), prepares the SQL
 * against a database built from the schema baseline and compares `stmt.columns()` with the keys
 * of the cast type.
 *
 * Run through `npm run check:sql-rows -w nw-tracker-server`, which points `NW_TRACKER_TEST_DB` at
 * a scratch database: importing `db.ts` builds or migrates whatever it opens.
 *
 * A statement that runs on another database than the main one (the demo's analytics file, an
 * attached copy) says so on its line or the line above: `// sql-rows-ok: <reason>`.
 *
 *   --report   print every finding class in full (dynamic statements, untyped columns,
 *              nullable columns typed without null) instead of only the failures.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Node, Project, SyntaxKind, type CallExpression, type Type } from "ts-morph";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The database is built anew by every run, so it is the schema of the commit under check and
// nothing else: only a file named for this check is ever deleted.
const scratchName = process.env.NW_TRACKER_TEST_DB?.trim();
if (!scratchName || !path.basename(scratchName).endsWith(".sql-rows.db")) {
  throw new Error("check-sql-row-shapes: NW_TRACKER_TEST_DB must name a scratch «….sql-rows.db» (run it through npm run check:sql-rows)");
}
const scratchPath = path.isAbsolute(scratchName) ? scratchName : path.join(serverDir, "data", scratchName);
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(scratchPath + suffix, { force: true });
const { db } = await import("../src/db.js");
const report = process.argv.includes("--report");

const project = new Project({ tsConfigFilePath: path.join(serverDir, "tsconfig.json") });

type Finding = { where: string; detail: string };
const missing: Finding[] = [];
const untyped: Finding[] = [];
const nullable: Finding[] = [];
const dynamic: Finding[] = [];
const unprepared: Finding[] = [];
const uncast: Finding[] = [];
const opaque: Finding[] = [];
const counts = { statements: 0, checked: 0, pluck: 0, uncast: 0, opaque: 0, elsewhere: 0 };

const notNullByTable = new Map<string, Map<string, boolean>>();
function columnIsNotNull(table: string, column: string): boolean | null {
  let cols = notNullByTable.get(table);
  if (!cols) {
    cols = new Map();
    const rows = db.prepare(`SELECT name, "notnull" AS nn, pk, type FROM pragma_table_info(?)`).all(table) as {
      name: string;
      nn: number;
      pk: number;
      type: string;
    }[];
    // A sole INTEGER PRIMARY KEY is the rowid: never null, whatever the declaration says.
    const pks = rows.filter((r) => r.pk > 0);
    const [solePk] = pks.length === 1 ? pks : [];
    for (const r of rows) {
      cols.set(r.name, r.nn === 1 || (solePk === r && r.type.toUpperCase() === "INTEGER"));
    }
    notNullByTable.set(table, cols);
  }
  return cols.get(column) ?? null;
}

/** The SQL text of an expression when it is known at compile time, else null. */
function staticSql(node: Node, depth = 0): string | null {
  if (depth > 6) return null;
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) return node.getLiteralValue();
  if (Node.isParenthesizedExpression(node)) return staticSql(node.getExpression(), depth + 1);
  if (Node.isTemplateExpression(node)) {
    let out = node.getHead().getLiteralText();
    for (const span of node.getTemplateSpans()) {
      const tail = span.getLiteral().getLiteralText();
      let part = staticSql(span.getExpression(), depth + 1);
      // `IN (${ids.map(() => "?").join(",")})`: the list's length never changes the columns.
      if (part == null && /\bIN\s*\(\s*$/i.test(out) && /^\s*\)/.test(tail)) part = "?";
      if (part == null) return null;
      out += part + tail;
    }
    return out;
  }
  // A statement with an optional fragment is checked with the fragment in (its first branch).
  if (Node.isConditionalExpression(node)) {
    const yes = staticSql(node.getWhenTrue(), depth + 1);
    return yes != null && staticSql(node.getWhenFalse(), depth + 1) != null ? yes : null;
  }
  if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
    const l = staticSql(node.getLeft(), depth + 1);
    const r = staticSql(node.getRight(), depth + 1);
    return l == null || r == null ? null : l + r;
  }
  if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
    const t = node.getType();
    if (t.isStringLiteral()) return t.getLiteralValue() as string;
    if (t.isNumberLiteral()) return String(t.getLiteralValue());
    if (Node.isIdentifier(node)) {
      for (const decl of node.getSymbol()?.getAliasedSymbol()?.getDeclarations() ?? node.getSymbol()?.getDeclarations() ?? []) {
        if (Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === "const") {
          const init = decl.getInitializer();
          if (init) return staticSql(init, depth + 1);
        }
      }
    }
  }
  return null;
}

/** `x.prepare(sql)` behind a statement expression: the call itself, or the const it was stored in. */
function prepareCallOf(node: Node): { call: CallExpression; plucked: boolean } | null {
  let cur: Node = node;
  let plucked = false;
  for (let i = 0; i < 6; i++) {
    if (Node.isParenthesizedExpression(cur)) {
      cur = cur.getExpression();
      continue;
    }
    if (Node.isCallExpression(cur)) {
      const callee = cur.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) return null;
      const name = callee.getName();
      if (name === "prepare") return { call: cur, plucked };
      if (name === "pluck" || name === "raw" || name === "expand") {
        plucked = true;
        cur = callee.getExpression();
        continue;
      }
      return null;
    }
    if (Node.isIdentifier(cur)) {
      const decls = cur.getSymbol()?.getDeclarations() ?? [];
      const [decl] = decls;
      if (decls.length !== 1 || !decl || !Node.isVariableDeclaration(decl)) return null;
      const init = decl.getInitializer();
      if (!init) return null;
      cur = init;
      continue;
    }
    return null;
  }
  return null;
}

/** The object type a row cast names: `T`, `T | undefined`, `T[]`, `IterableIterator<T>`. */
function rowTypeOf(type: Type): Type | null {
  let t = type;
  if (t.isUnion()) {
    const rest = t.getUnionTypes().filter((u) => !u.isUndefined() && !u.isNull());
    if (rest.length !== 1 || !rest[0]) return null;
    t = rest[0];
  }
  if (t.isArray()) {
    const el = t.getArrayElementType();
    if (!el) return null;
    t = el;
  } else if (t.getSymbol()?.getName() === "IterableIterator") {
    const [el] = t.getTypeArguments();
    if (!el) return null;
    t = el;
  }
  if (t.isAny() || t.isUnknown() || t.isArray() || t.isUnion() || t.getStringIndexType()) return null;
  if (!t.isObject() && !t.isIntersection()) return null;
  return t.getProperties().length > 0 ? t : null;
}

for (const sf of project.getSourceFiles()) {
  const file = path.relative(serverDir, sf.getFilePath());
  if (!file.startsWith("src/") || /\.test\.ts$/.test(file) || file.startsWith("src/test/")) continue;
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    const method = callee.getName();
    if (method !== "get" && method !== "all" && method !== "iterate") continue;
    const prepared = prepareCallOf(callee.getExpression());
    if (!prepared) continue;
    const where = `${file}:${call.getStartLineNumber()}`;
    const lines = sf.getFullText().split("\n").slice(Math.max(0, call.getStartLineNumber() - 2), call.getEndLineNumber());
    if (lines.some((l) => /\/\/ sql-rows-ok: \S/.test(l))) {
      counts.elsewhere++;
      continue;
    }
    counts.statements++;
    if (prepared.plucked) {
      counts.pluck++;
      continue;
    }
    let outer: Node = call;
    // The cast may sit around a choice of statements: `(a ? s1.get() : s2.get()) as Row`, `x ?? s.get()`.
    for (;;) {
      const up = outer.getParentOrThrow();
      const passes =
        Node.isParenthesizedExpression(up) ||
        (Node.isConditionalExpression(up) && up.getCondition() !== outer) ||
        (Node.isBinaryExpression(up) && up.getOperatorToken().getKind() === SyntaxKind.QuestionQuestionToken);
      if (!passes) break;
      outer = up;
    }
    const parent = outer.getParentOrThrow();
    if (!Node.isAsExpression(parent)) {
      counts.uncast++;
      uncast.push({ where, detail: parent.getKindName() + " " + parent.getText().replace(/\s+/g, " ").slice(0, 80) });
      continue;
    }
    const rowType = rowTypeOf(parent.getType());
    if (!rowType) {
      counts.opaque++;
      opaque.push({ where, detail: parent.getType().getText(parent).slice(0, 100) });
      continue;
    }
    const [sqlArg] = prepared.call.getArguments();
    const sql = sqlArg ? staticSql(sqlArg) : null;
    if (sql == null) {
      dynamic.push({ where, detail: (sqlArg?.getText() ?? "").replace(/\s+/g, " ").slice(0, 90) });
      continue;
    }
    let columns: { name: string; table: string | null; column: string | null }[];
    try {
      columns = db.prepare(sql).columns();
    } catch (e) {
      unprepared.push({ where, detail: e instanceof Error ? e.message : String(e) });
      continue;
    }
    counts.checked++;
    const selected = new Map(columns.map((c) => [c.name, c]));
    const props = rowType.getProperties();
    for (const prop of props) {
      const name = prop.getName();
      const col = selected.get(name);
      const propType = prop.getTypeAtLocation(parent);
      if (!col) {
        if (prop.isOptional()) continue;
        missing.push({ where, detail: `type key «${name}» is not a column of the statement` });
        continue;
      }
      if (col.table && col.column && columnIsNotNull(col.table, col.column) === false) {
        const takesNull = propType.isNull() || propType.isAny() || propType.isUnknown() || (propType.isUnion() && propType.getUnionTypes().some((u) => u.isNull()));
        if (!takesNull) nullable.push({ where, detail: `«${name}» reads ${col.table}.${col.column}, which may be NULL, typed ${propType.getText(parent).slice(0, 60)}` });
      }
    }
    const typed = new Set(props.map((p) => p.getName()));
    for (const c of columns) {
      if (!typed.has(c.name)) untyped.push({ where, detail: `column «${c.name}» is selected but the type does not name it` });
    }
  }
}

function print(title: string, rows: Finding[]): void {
  console.log(`\n${title}: ${rows.length}`);
  for (const r of rows) console.log(`  ${r.where}  ${r.detail}`);
}

console.log(
  `sql row shapes: ${counts.statements} statements read; ${counts.checked} checked, ${dynamic.length} dynamic, ` +
    `${counts.pluck} plucked, ${counts.uncast} not cast, ${counts.opaque} cast to a type with no keys to hold` +
    (counts.elsewhere ? `; ${counts.elsewhere} on another database, left out` : "")
);
print("Type key the statement does not select", missing);
print("Statement the baseline database refuses", unprepared);
if (report) {
  print("Dynamic SQL (listed, not checked)", dynamic);
  print("Result not cast", uncast);
  print("Cast to a type with no keys", opaque);
  print("Selected column the type does not name", untyped);
  print("Nullable column typed without null (unfiltered: a WHERE or a join can rule the null out)", nullable);
} else {
  console.log(`\n(${untyped.length} selected columns no type names, ${nullable.length} nullable columns typed without null: --report lists them)`);
}
db.close();
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(scratchPath + suffix, { force: true });
process.exit(missing.length + unprepared.length > 0 ? 1 : 0);
