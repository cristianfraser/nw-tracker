/**
 * The condition triage's own bookkeeping, pruned once a Chile day with the app messages
 * (`pruneAppMessagesAfterDailySnapshot`): broker lists after 90 days (their problems stay),
 * answers after a year, attempts after 90 days, fix reviews after 14 days or once their fix is
 * confirmed, the shadow records after 14 days. Findings go with their episode's notification.
 */
import { db } from "../db.js";
import { pruneBrokerListCompares } from "./brokerListCompares.js";
import { pruneReviews } from "./reviews.js";
import { pruneShadowRecords } from "./shadowBundles.js";

export function pruneConditionTriage(): { lists: number; answers: number; attempts: number; reviews: number; shadow: number } {
  const lists = pruneBrokerListCompares();
  const answers = db.prepare(`DELETE FROM condition_answers WHERE created_at < datetime('now', '-365 days')`).run().changes;
  const attempts = db.prepare(`DELETE FROM condition_triage_attempts WHERE created_at < datetime('now', '-90 days')`).run().changes;
  const reviews = pruneReviews();
  const shadow = pruneShadowRecords();
  return { lists, answers, attempts, reviews, shadow };
}
