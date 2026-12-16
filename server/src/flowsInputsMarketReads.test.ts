import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CACHE_FAMILIES, MARKET_DATA_TABLES } from "./cacheFamilies.js";
import { aggregationCacheKeysForTest, clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { flowDepositRowsInUnit } from "./flowsDeposits.js";
import { cachedExpensesSpentLines, cachedExpensesSpentPayload } from "./flowsExpensesSpent.js";
import { gastosMonthRows } from "./flowsExpensesGastos.js";
import {
  cachedFlowsExpenseLinesList,
  cachedFlowsExpensesFinancingCandidates,
  cachedFlowsExpensesSummary,
} from "./flowsExpenseLineLists.js";
import { cachedFlowsExpenseLines, cachedMortgageCarryingEvents } from "./flowsMortgageCarrying.js";
import { cachedFlowsIncome } from "./flowsOverview.js";
import { globalSyncStatePath } from "./globalSyncState.js";
import { WRITE_LOGGED_TABLES } from "./markInputTriggers.js";

/**
 * The flows inputs (`flows.overview.inputs|`) declare the market tables they read
 * (`marketReads`, `cacheFamilies.ts`): a change of any other market table — a close, a split, the
 * proxy basket — keeps them. Pinned here by building every input with the other market tables
 * hidden (renamed inside a rolled-back transaction, so any statement reading one throws), and with
 * no read of the global sync state (the one market input no table holds, which only the market
 * notice covers — the family ignores that notice). The other logged tables they ignore
 * (`ignoresTables`: a write of one — an import's batch record — keeps them) are pinned for any data:
 * no module whose SQL reads one is imported, at any depth, by the modules that build the inputs.
 */
afterAll(() => clearAggregationCache());

const flowsInputs = CACHE_FAMILIES.flows_inputs!;
const UNREAD = [...MARKET_DATA_TABLES].filter((t) => !flowsInputs.marketReads!.includes(t)).sort();
const IGNORED = flowsInputs.ignoresTables!;

const SRC = path.dirname(fileURLToPath(import.meta.url));
/** The modules that build the flows inputs' entries (every caller of `cacheKeyFlowsInputs`). */
const INPUT_MODULES = ["flowsExpenseLineLists.ts", "flowsMortgageCarrying.ts", "flowsExpensesSpent.ts", "flowsOverview.ts"];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(full);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [full] : [];
  });
}

/** Every module the given ones import, statically or dynamically, at any depth (themselves included). */
function reachableModules(roots: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = roots.map((r) => path.join(SRC, r));
  while (stack.length > 0) {
    const file = stack.pop();
    if (file == null) break;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of fs.readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)\.js["']/g)) {
      const target = path.resolve(path.dirname(file), `${m[1]}.ts`);
      if (fs.existsSync(target)) stack.push(target);
    }
  }
  return seen;
}

/** The modules whose SQL names `table` after FROM or JOIN (a read, or a delete: either way not ignored lightly). */
function modulesReading(table: string, files: readonly string[]): string[] {
  const read = new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\b`, "i");
  return files.filter((f) => !f.endsWith("schemaBaseline.ts") && read.test(fs.readFileSync(f, "utf8")));
}

/** Every flows input, built from an empty cache: the cached entries and the lazily filled parts. */
function buildEveryFlowsInput(): void {
  clearAggregationCache();
  const lines = cachedFlowsExpenseLines();
  cachedFlowsIncome();
  const month = chileCalendarTodayYmd().slice(0, 7);
  for (const unit of ["clp", "usd", "eur"]) {
    flowDepositRowsInUnit(unit);
    cachedMortgageCarryingEvents(unit);
    for (const mode of ["split", "total"] as const) gastosMonthRows(lines, mode, unit);
    const opts = { unit, mode: "split" as const, level: "category" as const, excludedBigGroups: new Set<string>(), includePreTax: false };
    for (const range of ["90d", "1y", "5y", "total"] as const) cachedExpensesSpentPayload(opts, range);
    cachedExpensesSpentLines(opts, { month, day: null, category: null });
    cachedFlowsExpensesSummary(unit);
    cachedFlowsExpenseLinesList(unit, { kind: "uncategorized", include_pre_tax: false });
    cachedFlowsExpenseLinesList(unit, { kind: "deposit_matched", include_pre_tax: true });
    cachedFlowsExpensesFinancingCandidates(unit);
  }
}

/** Run `fn` with `tables` renamed away, inside a transaction that is rolled back. */
function withTablesHidden(tables: readonly string[], fn: () => void): void {
  db.exec("BEGIN");
  try {
    for (const t of tables) db.exec(`ALTER TABLE ${t} RENAME TO vitest_hidden_${t}`);
    fn();
  } finally {
    db.exec("ROLLBACK");
    clearAggregationCache();
  }
}

describe("flows inputs: the market tables they read", () => {
  it("builds with every market table they do not declare hidden", () => {
    expect(UNREAD).toContain("equity_daily");
    expect(() => withTablesHidden(UNREAD, buildEveryFlowsInput)).not.toThrow();
  }, 120_000);

  it("hiding a table they declare fails the build (the check sees reads)", () => {
    expect(() => withTablesHidden(["fx_daily"], buildEveryFlowsInput)).toThrow(/no such table: fx_daily/);
  }, 120_000);

  it("imports no module that reads a table they ignore", () => {
    const files = sourceFiles(SRC);
    const reachable = reachableModules(INPUT_MODULES);
    // The check sees reads: the expense lines' own tables are read by modules they import.
    expect(modulesReading("cc_statement_lines", files).some((f) => reachable.has(f))).toBe(true);
    const reached = IGNORED.flatMap((t) => modulesReading(t, files).filter((f) => reachable.has(f)).map((f) => `${t}: ${path.relative(SRC, f)}`));
    expect(reached).toEqual([]);
  });

  it("builds with every table they ignore hidden", () => {
    expect(() => withTablesHidden(IGNORED, buildEveryFlowsInput)).not.toThrow();
  }, 120_000);

  it("ignores only logged tables outside the market ones (a misspelt name would never match a write)", () => {
    expect(IGNORED.filter((t) => MARKET_DATA_TABLES.has(t) || !WRITE_LOGGED_TABLES.includes(t))).toEqual([]);
  });

  it("builds every flows input and reads no global sync state", () => {
    const stat = vi.spyOn(fs, "statSync");
    const read = vi.spyOn(fs, "readFileSync");
    buildEveryFlowsInput();
    const statePath = globalSyncStatePath();
    const touched = [...stat.mock.calls, ...read.mock.calls].filter((c) => String(c[0]) === statePath);
    expect(touched).toEqual([]);
    // The builds above are the family's entries (the check covered what is cached).
    expect(aggregationCacheKeysForTest().some((k) => k.startsWith(flowsInputs.prefix))).toBe(true);
  }, 120_000);
});
