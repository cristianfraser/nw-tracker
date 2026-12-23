import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Database as BetterSqliteDb } from "better-sqlite3";
import { db } from "./db.js";
import { demoAnalyticsDb } from "./demoAnalytics.js";
import { deploymentProfile } from "./config.js";

/**
 * Where the usage log lives. The personal instance: the main DB (migration 247). The hosted
 * demo: its persistent analytics file (`DEMO_ANALYTICS_DB`), because the demo's own DB is
 * replaced when its story is generated again — the same migration file is applied there at first use (its
 * statements are IF NOT EXISTS).
 */

const USAGE_SCHEMA_FILES = ["247_usage_log.sql"] as const;
const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

let demoReady = false;

export function usageDb(): BetterSqliteDb {
  if (!deploymentProfile().usageInAnalyticsDb) return db;
  const analytics = demoAnalyticsDb();
  if (!demoReady) {
    prepareDemoUsageDb(analytics);
    demoReady = true;
  }
  return analytics;
}

/** Applies the usage schema to the demo's analytics file. */
export function prepareDemoUsageDb(analytics: BetterSqliteDb): void {
  analytics.transaction(() => {
    for (const file of USAGE_SCHEMA_FILES) {
      analytics.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
    }
  })();
}

