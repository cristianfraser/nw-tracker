/**
 * Conventions guard (AGENTS.md "Language and i18n" + number formatting):
 *
 * 1. No hardcoded Spanish UI copy in client source — string literals / JSX text with
 *    Spanish-only characters (á é í ó ú ñ ¿ ¡) belong in client/src/i18n/locales/es.json.
 *    Comments are stripped before scanning (Spanish domain terms in comments are fine).
 * 2. No `Intl.NumberFormat` outside client/src/format.ts — all number formatting goes
 *    through the format.ts helpers so the decimal-separator preference applies.
 * 3. No `toLocaleString("<locale>")` for numbers. Calls with date options
 *    (dateStyle/timeStyle/weekday/…) near the call are exempt — but prefer the
 *    date conventions in AGENTS.md: ISO numerics + formatDateLabel.ts month names.
 * 4. No month-name tables outside client/src/formatDateLabel.ts — a private
 *    «ene … dic» table ignores the UI language; month labels go through its helpers.
 *    Detected by the table's January entry ("ene", "enero", "Jan", "January").
 *
 * 5. Migration SQL safety (server/migrations/*.sql): the runner splits statements naively
 *    on every `;` and strips `--` comments without lexing string literals (db.ts
 *    splitMigrationStatements). Files must not contain CREATE TRIGGER, `;` or `--` inside
 *    single-quoted literals, or unterminated literals — use a POST_MIGRATION_HOOKS entry
 *    in db.ts for those data transforms.
 *
 * 6. No `isFetching` / `isRefetching` in client/src/components or client/src/pages — a view
 *    dims on `queryShowsLoading(q)` (queries/pageShapeReady.ts: `isPending || isPlaceholderData`),
 *    never on a background refetch (the live-quotes stamp refetches every query on each tick).
 *
 * 7. No ticker-suffix parsing outside server/src/priceProviders/ (server/src, client/src,
 *    ingest/src): an instrument's market, currency and display symbol are registered facts
 *    (market_symbols, requireMarketSymbol), never read from `.SN` / `.L` / `-USD`. Flags
 *    `.endsWith(".XX")` / `.endsWith("-USD")`, `lastIndexOf(".")` on a ticker or symbol, a
 *    `\.SN$`-style regex, and `LIKE '%.SN'` / `'%.L'` / `'%-USD'` in SQL strings.
 *
 * 8–13. Currency hardcoding — see the block above the currency rules below (hard fails).
 *
 * 14. No `type="number"` inputs in client/src: the browser parses those by its own locale. A
 *     number field is a text input read through `parseNumberInput` (format.ts). A chart axis's
 *     `type="number"` is not an input and is not flagged.
 * 15. No package script calls `tsc` except through `scripts/tsc.mjs`: both TypeScript packages
 *     ship a `tsc` bin, and only the wrapper picks TypeScript 7.
 *
 * 16. A raw `JSON.parse(` in server/src, client/src, ingest/src or server/contracts/src (tests,
 *     `test/` folders and the helper's own file excepted) carries `// json-ok: <reason>` on its
 *     line or the line above, saying why no schema is needed there. A read that can be checked goes
 *     through `parseJsonWith(schema, text, what)` (server/contracts/src/formats/json.ts) instead.
 *     `JSON_PARSE_PENDING` lists the external-input reads still waiting for a schema.
 *
 * 17. No comparison with a market id outside the session engine (server/src, client/src,
 *     ingest/src; `marketSession.ts`, `syncSourceIds.ts`, migration hooks, the demo's data and
 *     tests excepted): a market is a row of `markets` (docs/history/market-data-model-plan.md), so code asks
 *     the row's fields (`requireMarket`, `isAroundTheClockMarket`, `marketEodSourceOf`) or names the
 *     engine's `NYSE` where New York is the code's nature. Flags `=== "london"`, `!== "crypto24"`,
 *     `case "santiago":` for the ids in `MARKET_IDS`.
 *
 * 18. No reading of a note's text in server/src (tests, migration hooks and the demo's data excepted): a
 *     note is for people, so what the code needs is a column. Flags `note.startsWith(…)` and its
 *     siblings, a regex tested on a note, and `note LIKE`, `substr(note` or `WHERE note =` in SQL.
 *     Text a bank printed is a description (`movementDescription`), not a note, and is not flagged.
 *
 * Escape hatch: append `// convention-ok: <reason>` to a line to exempt it.
 * Run: `npm run check:conventions` (root) — part of `npm run typecheck`.
 */
import fs from "node:fs";
import path from "node:path";

const CLIENT_SRC = path.join(process.cwd(), "client", "src");
const MIGRATIONS_DIR = path.join(process.cwd(), "server", "migrations");
const FORMAT_TS = path.join(CLIENT_SRC, "format.ts");
const FORMAT_DATE_LABEL_TS = path.join(CLIENT_SRC, "formatDateLabel.ts");
const SPANISH_CHARS = /[áéíóúñÁÉÍÓÚÑ¿¡]/;
/** The January entry of a month-name table, Spanish or English, short or full. */
const MONTH_TABLE_ENTRY = /["'`](ene|enero|jan|january)["'`]/i;
const VIEW_DIRS = [path.join(CLIENT_SRC, "components"), path.join(CLIENT_SRC, "pages")];
const DATE_OPTION_HINT = /dateStyle|timeStyle|weekday|year|month|day|hour|minute|second/;

/** Blank out comments while preserving line structure (naive; good enough for a guard). */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, pre) => pre + " ".repeat(m.length - pre.length));
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "locales" || entry.name === "node_modules") continue;
      yield* walk(p);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      yield p;
    }
  }
}

const problems = [];

for (const file of walk(CLIENT_SRC)) {
  const rel = path.relative(process.cwd(), file);
  const raw = fs.readFileSync(file, "utf8");
  const rawLines = raw.split("\n");
  const lines = stripComments(raw).split("\n");

  lines.forEach((line, i) => {
    if (/\/\/ convention-ok/.test(rawLines[i] ?? "")) return;
    const loc = `${rel}:${i + 1}`;

    if (SPANISH_CHARS.test(line)) {
      problems.push(`${loc}: hardcoded Spanish copy — move it to es.json and use t()/Trans\n    ${line.trim().slice(0, 100)}`);
    }

    if (file !== FORMAT_TS && /Intl\.NumberFormat/.test(line)) {
      problems.push(`${loc}: Intl.NumberFormat outside format.ts — use the format.ts helpers`);
    }

    if (file !== FORMAT_DATE_LABEL_TS && MONTH_TABLE_ENTRY.test(line)) {
      problems.push(`${loc}: month-name table outside formatDateLabel.ts — use its helpers so the label follows the UI language`);
    }

    if (/(?<![-\w])type=\{?["']number["']\}?/.test(line) && !/<[XYZ]Axis\b/.test(line)) {
      problems.push(`${loc}: type="number" input — the browser parses it by its own locale; use a text input read through parseNumberInput (format.ts)`);
    }

    if (VIEW_DIRS.some((d) => file.startsWith(d + path.sep)) && /\bis(Re)?[Ff]etching\b/.test(line)) {
      problems.push(`${loc}: isFetching in a view — dim on queryShowsLoading(q) (isPending || isPlaceholderData), never on a background refetch`);
    }

    if (file !== FORMAT_TS && /toLocaleString\(\s*["']/.test(line)) {
      const context = lines.slice(i, i + 4).join(" ");
      if (!DATE_OPTION_HINT.test(context)) {
        problems.push(`${loc}: toLocaleString with a hardcoded locale for numbers — use the format.ts helpers (dates with es-CL are fine)`);
      }
    }
  });
}

/** Ticker-suffix parsing (rule 7); the provider adapters are the one place that knows a symbol's shape. */
const TICKER_SUFFIX_ROOTS = ["server", "client", "ingest"].map((d) => path.join(process.cwd(), d, "src"));
const PRICE_PROVIDERS_DIR = path.join(process.cwd(), "server", "src", "priceProviders");
const TICKER_SUFFIX_PATTERNS = [
  [/\.endsWith\(\s*["'`]\.[A-Z]{1,4}["'`]/, "endsWith on an exchange suffix"],
  [/\.endsWith\(\s*["'`]-USD["'`]/, "endsWith on -USD"],
  [/\b\w*(ticker|symbol|sym)\w*\.lastIndexOf\(\s*["']\.["']/i, "lastIndexOf(\".\") on a ticker"],
  [/\/[^/\n]*\\\.(SN|L|NYB)\$\//, "regex on an exchange suffix"],
  [/LIKE\s+'%(\.(SN|L|NYB)|-USD)'/i, "SQL LIKE on a ticker suffix"],
];
for (const root of TICKER_SUFFIX_ROOTS) {
  if (!fs.existsSync(root)) continue;
  for (const file of walk(root)) {
    if (file.startsWith(PRICE_PROVIDERS_DIR + path.sep)) continue;
    const rel = path.relative(process.cwd(), file);
    const raw = fs.readFileSync(file, "utf8");
    const rawLines = raw.split("\n");
    stripComments(raw).split("\n").forEach((line, i) => {
      if (/\/\/ convention-ok/.test(rawLines[i] ?? "")) return;
      for (const [re, what] of TICKER_SUFFIX_PATTERNS) {
        if (re.test(line)) {
          problems.push(`${rel}:${i + 1}: ${what} — an instrument's market and currency come from the registry (requireMarketSymbol), not its spelling\n    ${line.trim().slice(0, 100)}`);
        }
      }
    });
  }
}

/** Market-id comparisons (rule 17). Every id a `markets` row has, or a phase of the plan adds. */
const MARKET_IDS = ["nyse", "santiago", "london", "crypto24", "seoul", "tokyo", "hong_kong"];
const MARKET_ID_ALT = MARKET_IDS.join("|");
const MARKET_ID_PATTERNS = [
  new RegExp(`(===|!==|==|!=)\\s*["'\`](${MARKET_ID_ALT})["'\`]`),
  new RegExp(`["'\`](${MARKET_ID_ALT})["'\`]\\s*(===|!==|==|!=)`),
  new RegExp(`\\bcase\\s+["'\`](${MARKET_ID_ALT})["'\`]\\s*:`),
];
const MARKET_ID_ALLOWED = [
  path.join("server", "src", "marketSession.ts"),
  path.join("server", "src", "syncSourceIds.ts"),
];
const MARKET_ID_ALLOWED_DIRS = [
  path.join("server", "src", "migrationHooks") + path.sep,
  path.join("server", "src", "demoData") + path.sep,
  path.join("server", "src", "test") + path.sep,
];
for (const root of TICKER_SUFFIX_ROOTS) {
  if (!fs.existsSync(root)) continue;
  for (const file of walk(root)) {
    const rel = path.relative(process.cwd(), file);
    if (MARKET_ID_ALLOWED.includes(rel) || MARKET_ID_ALLOWED_DIRS.some((d) => rel.startsWith(d))) continue;
    const raw = fs.readFileSync(file, "utf8");
    const rawLines = raw.split("\n");
    stripComments(raw).split("\n").forEach((line, i) => {
      if (/\/\/ convention-ok/.test(rawLines[i] ?? "")) return;
      if (MARKET_ID_PATTERNS.some((re) => re.test(line))) {
        problems.push(`${rel}:${i + 1}: a comparison with a market id — ask the market's row (requireMarket, isAroundTheClockMarket, marketEodSourceOf) or name NYSE\n    ${line.trim().slice(0, 100)}`);
      }
    });
  }
}

/**
 * Migration SQL safety: mirror db.ts splitMigrationStatements' blind spots. Walks the file
 * character-by-character tracking single-quoted literals ('' = escaped quote); outside
 * literals `--` comments are skipped. Flags `;` / `--` inside literals, CREATE TRIGGER,
 * and unterminated literals — all of which the naive `;` splitter would corrupt.
 */
function checkMigrationSql(rel, sql) {
  if (/create\s+trigger/i.test(sql.replace(/--[^\n]*/g, ""))) {
    problems.push(
      `${rel}: CREATE TRIGGER in migration SQL — the naive ; splitter breaks BEGIN…END bodies; use a POST_MIGRATION_HOOKS entry in db.ts`
    );
  }
  let line = 1;
  let inLiteral = false;
  let literalStartLine = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "\n") line++;
    if (inLiteral) {
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          i++; // escaped quote
        } else {
          inLiteral = false;
        }
      } else if (ch === ";") {
        problems.push(
          `${rel}:${line}: \`;\` inside a string literal — the migration runner splits on every ; (use a POST_MIGRATION_HOOKS entry in db.ts)`
        );
      } else if (ch === "-" && sql[i + 1] === "-") {
        problems.push(
          `${rel}:${line}: \`--\` inside a string literal — the migration runner strips it as a comment (use a POST_MIGRATION_HOOKS entry in db.ts)`
        );
        i++;
      }
    } else if (ch === "'") {
      inLiteral = true;
      literalStartLine = line;
    } else if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      line++;
    }
  }
  if (inLiteral) {
    problems.push(`${rel}:${literalStartLine}: unterminated string literal in migration SQL`);
  }
}

if (fs.existsSync(MIGRATIONS_DIR)) {
  for (const entry of fs.readdirSync(MIGRATIONS_DIR).sort()) {
    if (!entry.endsWith(".sql")) continue;
    const file = path.join(MIGRATIONS_DIR, entry);
    checkMigrationSql(path.relative(process.cwd(), file), fs.readFileSync(file, "utf8"));
  }
}

/**
 * Migration identity: the runner records a migration by its full filename and applies files in
 * name order, so two files with one number apply in an order nobody chose, and a renumbered file
 * runs again on every database that applied it under its old name. Every number names one file.
 */

if (fs.existsSync(MIGRATIONS_DIR)) {
  const byNumber = new Map();
  for (const entry of fs.readdirSync(MIGRATIONS_DIR).sort()) {
    if (!entry.endsWith(".sql")) continue;
    const m = /^(\d+)_/.exec(entry);
    if (!m) {
      problems.push(`server/migrations/${entry}: a migration filename starts with its number and an underscore (NNN_name.sql)`);
      continue;
    }
    const n = String(Number(m[1]));
    byNumber.set(n, [...(byNumber.get(n) ?? []), entry]);
  }
  for (const [n, entries] of byNumber) {
    if (entries.length < 2) continue;
    problems.push(
      `server/migrations: migration number ${n} names ${entries.length} files (${entries.join(", ")}) — give the newer one the next free number`
    );
  }
}

/**
 * No migration at or below the schema baseline's last one: the baseline stands for them, so a
 * database built from it records them as applied and a new file with such a number would never run
 * there. The one exception is `247_usage_log.sql`, which `server/src/usageDb.ts` applies itself.
 */
if (fs.existsSync(MIGRATIONS_DIR)) {
  const baselineSrc = fs.readFileSync(path.join(process.cwd(), "server", "src", "schemaBaseline.ts"), "utf8");
  const last = /SCHEMA_BASELINE_LAST_MIGRATION = "(\d+)_/.exec(baselineSrc);
  if (!last) throw new Error("check-conventions: SCHEMA_BASELINE_LAST_MIGRATION not found in server/src/schemaBaseline.ts");
  for (const entry of fs.readdirSync(MIGRATIONS_DIR).sort()) {
    const m = /^(\d+)_.*\.sql$/.exec(entry);
    if (!m || entry === "247_usage_log.sql" || Number(m[1]) > Number(last[1])) continue;
    problems.push(`server/migrations/${entry}: the schema baseline covers migrations up to ${last[1]}; number a new migration above it`);
  }
}

/**
 * Currency hardcoding (rules 8–13, docs/any-currency-plan.md «Guard, landing with A1»). A display
 * unit is any currency of `currencies`; code must not name a fixed set of them. Scans server/src,
 * client/src, server/contracts/src and ingest/src (tests and server/src/test excluded). Every hit
 * fails, unless its line says why the currency is native to its source (`// convention-ok: …`:
 * the F22 states pesos, a Santander feed has a peso and a dollar side). The ratchet baseline these
 * rules started with emptied on 2026-11-12 (docs/any-currency-plan.md C7) and was removed.
 *
 *  8. currency-formatter: formatClp / formatUsd / formatUsdFine in
 *     client/src/components or client/src/pages — format through the unit (formatCurrency,
 *     formatMoney), never a formatter named after one currency; a figure one currency by its nature
 *     (an F22 code, a receipt, a cartola) uses its named wrapper in client/src/formatNative.ts.
 *     A card's billing frame is its issuer's primary currency, not pesos by nature: its figures format
 *     in the frame currency the payload names (`billing_currency`).
 *  9. unit-literal-compare: `unit === "clp"`, `currency !== "usd"` (an identifier containing
 *     unit/currency against a currency literal), outside rates.ts / valueConvert.ts / displayUnits.ts.
 * 10. currency-list-literal: an array literal of two or more currency codes (`["clp", "usd"]`),
 *     outside the same three files.
 * 11. dto-currency-key: a `_clp` / `_usd` / `_eur` property key in server/contracts/src/dto.
 * 12. currency-type-union: a union of currency literals (`"clp" | "usd"`), outside the same three files.
 * 13. migration-currency-check (hard fail, no baseline): a migration numbered above
 *     CURRENCY_CHECK_FROM_MIGRATION with `CHECK (… IN ('clp' …))` — reference currencies(code).
 */
const CURRENCY_ROOTS = ["server/src", "client/src", "server/contracts/src", "ingest/src"].map((d) =>
  path.join(process.cwd(), d)
);
const SERVER_TEST_DIR = path.join(process.cwd(), "server", "src", "test");
const DTO_DIR = path.join(process.cwd(), "server", "contracts", "src", "dto");
const CURRENCY_NATIVE_FILES = new Set(
  ["rates.ts", "valueConvert.ts", "displayUnits.ts"].map((f) => path.join(process.cwd(), "server", "src", f))
);
/** Migrations up to this number predate the rule; a newer one must reference currencies(code). */
const CURRENCY_CHECK_FROM_MIGRATION = 312;
const CODE = `(?:clp|usd|eur|uf)`;
const CODE_LIT = `["'\`]${CODE}["'\`]`;
const CURRENCY_RULES = [
  {
    id: "currency-formatter",
    applies: (file) => VIEW_DIRS.some((d) => file.startsWith(d + path.sep)),
    re: /\b(formatClp|formatUsd|formatUsdFine)\s*\(/g,
    why: "a formatter named after one currency in a view — format through the unit (formatCurrency / formatMoney), or a native figure through its formatNative.ts wrapper",
  },
  {
    id: "unit-literal-compare",
    applies: (file) => !CURRENCY_NATIVE_FILES.has(file),
    re: new RegExp(
      `[\\w.]*(?:unit|currency)[\\w.]*\\s*[!=]==?\\s*${CODE_LIT}|${CODE_LIT}\\s*[!=]==?\\s*[\\w.]*(?:unit|currency)`,
      "gi"
    ),
    why: "a unit or currency compared with a literal code — read it from the currencies table (rates.ts / displayUnits.ts)",
  },
  {
    id: "currency-list-literal",
    applies: (file) => !CURRENCY_NATIVE_FILES.has(file),
    re: new RegExp(`\\[\\s*(?:${CODE_LIT}\\s*,\\s*)+${CODE_LIT}\\s*,?\\s*\\]`, "gi"),
    why: "a fixed list of currency codes — the currencies table lists them (displayUnits.ts)",
  },
  {
    id: "dto-currency-key",
    applies: (file) => file.startsWith(DTO_DIR + path.sep),
    re: /(?:^|[\s{,(])["']?\w+_(?:clp|usd|eur)["']?\s*\??\s*:/g,
    why: "a property key named after one currency in a DTO — carry {value, currency} or one value in the requested unit",
  },
  {
    id: "currency-type-union",
    applies: (file) => !CURRENCY_NATIVE_FILES.has(file),
    re: new RegExp(`${CODE_LIT}\\s*\\|\\s*${CODE_LIT}`, "gi"),
    why: "a union of currency literals — a currency is a string code from the currencies table",
  },
];

for (const root of CURRENCY_ROOTS) {
  if (!fs.existsSync(root)) continue;
  for (const file of walk(root)) {
    if (file.startsWith(SERVER_TEST_DIR + path.sep)) continue;
    const rules = CURRENCY_RULES.filter((r) => r.applies(file));
    if (rules.length === 0) continue;
    const rel = path.relative(process.cwd(), file).split(path.sep).join("/");
    const raw = fs.readFileSync(file, "utf8");
    const rawLines = raw.split("\n");
    stripComments(raw).split("\n").forEach((line, i) => {
      if (/\/\/ convention-ok/.test(rawLines[i] ?? "")) return;
      for (const rule of rules) {
        if ([...line.matchAll(rule.re)].length === 0) continue;
        problems.push(`${rel}:${i + 1}: ${rule.id} — ${rule.why}\n    ${line.trim().slice(0, 100)}`);
      }
    });
  }
}

/** Rule 18: a note read as state. */
const NOTE_READ_EXEMPT = ["test", "migrationHooks", "demoData"].map((d) => path.join(process.cwd(), "server", "src", d) + path.sep);
const NOTE_READS = [
  /\bnotes?\b(?:\s*\?\?\s*(?:""|''))?\)?[?!]?(?:\.(?:trim|trimStart|toLowerCase)\(\))*[?!]?\.(?:startsWith|endsWith|includes|match|indexOf)\(/i,
  /\.(?:test|exec)\(\s*(?:\w+\.)*notes?\b/,
  /\bnotes?\s+(?:NOT\s+)?(?:LIKE|GLOB)\b|\b(?:instr|substr)\(\s*(?:\w+\.)?notes?\b|\b(?:WHERE|AND|OR)\s+(?:\w+\.)?notes?\s*(?:=|IN)\s*(?!'')[?('@:]/,
];
for (const file of walk(path.join(process.cwd(), "server", "src"))) {
  if (NOTE_READ_EXEMPT.some((d) => file.startsWith(d)) || file.endsWith("schemaBaseline.ts")) continue;
  const raw = fs.readFileSync(file, "utf8");
  const rawLines = raw.split("\n");
  stripComments(raw).split("\n").forEach((line, i) => {
    if (/\/\/ convention-ok/.test(rawLines[i] ?? "") || !NOTE_READS.some((re) => re.test(line))) return;
    const rel = path.relative(process.cwd(), file).split(path.sep).join("/");
    problems.push(`${rel}:${i + 1}: note-as-state — code reads a note's text; store the fact in a column\n    ${line.trim().slice(0, 100)}`);
  });
}

/** Rule 13: a new migration's currency columns reference currencies(code), never a CHECK list. */
if (fs.existsSync(MIGRATIONS_DIR)) {
  for (const entry of fs.readdirSync(MIGRATIONS_DIR).sort()) {
    const m = /^(\d+)_.*\.sql$/.exec(entry);
    if (!m || Number(m[1]) <= CURRENCY_CHECK_FROM_MIGRATION) continue;
    const rel = path.relative(process.cwd(), path.join(MIGRATIONS_DIR, entry));
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, entry), "utf8").replace(/--[^\n]*/g, (c) => " ".repeat(c.length));
    const re = new RegExp(`CHECK\\s*\\([^;]*?\\bIN\\s*\\(\\s*'${CODE}'`, "gi");
    for (const hit of sql.matchAll(re)) {
      const line = sql.slice(0, hit.index + hit[0].length).split("\n").length;
      problems.push(`${rel}:${line}: migration-currency-check — a currency column must reference currencies(code), not CHECK (… IN ('clp' …))`);
    }
  }
}

/**
 * Rule 16: every raw `JSON.parse(` either goes through `parseJsonWith` (contracts, `formats/json.ts`)
 * or says why it needs no schema (`// json-ok: <reason>` on its line or the line above).
 */
const JSON_PARSE_ROOTS = ["server/src", "client/src", "ingest/src", "server/contracts/src"].map((d) => path.join(process.cwd(), d));
const JSON_PARSE_HELPER = path.join(process.cwd(), "server", "contracts", "src", "formats", "json.ts");
/**
 * External inputs (a third party's answer, a user-edited config, a bank or broker capture) read
 * with a cast and no schema yet. Each schema must be verified against real captures before it
 * replaces the cast, so the file stays listed, with the number of such sites in it, until then.
 * The rule fails when a listed file has more unannotated sites than its count (a new unchecked
 * read) and when it has fewer (the list must shrink when a site is fixed).
 */
const JSON_PARSE_PENDING = new Map([
  ["server/src/bcentralApi.ts", 1],
  ["server/src/equityBolsaSantiagoEod.ts", 1],
  ["server/src/equityYahooEod.ts", 1],
  ["server/src/priceProviders/yahoo.ts", 1],
  ["ingest/src/config.ts", 1],
  ["ingest/src/lider/importCardMovementsMain.ts", 1],
  ["ingest/src/metlife/read.ts", 1],
  ["ingest/src/racional/stagedReads.ts", 1],
  ["ingest/src/santander/checkingUsdFeed.ts", 1],
  ["ingest/src/santander/importCardMovementsMain.ts", 2],
  ["ingest/src/santander/statementJson.ts", 1],
]);
const jsonParsePendingSeen = new Map();
for (const root of JSON_PARSE_ROOTS) {
  if (!fs.existsSync(root)) continue;
  for (const file of walk(root)) {
    if (file === JSON_PARSE_HELPER) continue;
    const rel = path.relative(process.cwd(), file).split(path.sep).join("/");
    if (/(^|\/)(test|tests)\//.test(rel)) continue;
    const rawLines = fs.readFileSync(file, "utf8").split("\n");
    stripComments(rawLines.join("\n")).split("\n").forEach((line, i) => {
      if (!/\bJSON\.parse\(/.test(line)) return;
      if (/\/\/ json-ok: \S/.test(rawLines[i] ?? "") || /\/\/ json-ok: \S/.test(rawLines[i - 1] ?? "")) return;
      if (JSON_PARSE_PENDING.has(rel)) {
        jsonParsePendingSeen.set(rel, [...(jsonParsePendingSeen.get(rel) ?? []), i + 1]);
        return;
      }
      problems.push(`${rel}:${i + 1}: json-parse — read it through parseJsonWith(schema, text, what) (nw-tracker-contracts), or say why no schema is needed: // json-ok: <reason>\n    ${line.trim().slice(0, 100)}`);
    });
  }
}
for (const [rel, allowed] of JSON_PARSE_PENDING) {
  const seen = jsonParsePendingSeen.get(rel) ?? [];
  if (seen.length > allowed) {
    problems.push(`${rel}:${seen.join(",")}: json-parse — ${seen.length} unannotated JSON.parse site(s), JSON_PARSE_PENDING allows ${allowed}: use parseJsonWith or add // json-ok: <reason>`);
  } else if (seen.length < allowed) {
    problems.push(`${rel}: json-parse — JSON_PARSE_PENDING lists ${allowed} unannotated site(s) but ${seen.length} remain: lower or delete the entry in scripts/check-conventions.mjs`);
  }
}

// Rule 15: a package script that calls `tsc` directly (not through scripts/tsc.mjs).
for (const rel of ["package.json", "client/package.json", "server/package.json", "ingest/package.json", "server/contracts/package.json"]) {
  const scripts = JSON.parse(fs.readFileSync(path.join(process.cwd(), rel), "utf8")).scripts ?? {};
  for (const [name, command] of Object.entries(scripts)) {
    if (/(^|[\s;&|(/])tsc(\s|$)/.test(String(command).replaceAll("scripts/tsc.mjs", ""))) {
      problems.push(`${rel}: script "${name}" calls tsc directly — use node <root>/scripts/tsc.mjs (TypeScript 7)`);
    }
  }
}

if (problems.length > 0) {
  console.error(`check-conventions: ${problems.length} problem(s)\n`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log("check-conventions: ok");
