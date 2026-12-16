/**
 * The condition triage's own bookkeeping, pruned once a Chile day with the app messages
 * (`pruneAppMessagesAfterDailySnapshot`): broker lists after 90 days (their problems stay),
 * answers after a year, attempts after 90 days. Findings go with their episode's notification.
 */
import { db } from "../db.js";
import { pruneBrokerListCompares } from "./brokerListCompares.js";

export function pruneConditionTriage(): { lists: number; answers: number; attempts: number } {
  const lists = pruneBrokerListCompares();
  const answers = db.prepare(`DELETE FROM condition_answers WHERE created_at < datetime('now', '-365 days')`).run().changes;
  const attempts = db.prepare(`DELETE FROM condition_triage_attempts WHERE created_at < datetime('now', '-90 days')`).run().changes;
  return { lists, answers, attempts };
}
