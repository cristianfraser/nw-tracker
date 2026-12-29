/**
 * Whether a read of Fintual's goals is waited for at a moment, and which publish day it is for: from
 * 18:00 Chile of a business day, or of the last day of a block of others. Before 18:00 only as a carry:
 * an evening before that is unresolved, a held fund whose bar of the publish day is still missing (a late
 * publisher, which the signatures cannot see), or the user marking the source stale, which always polls.
 *
 * Asked twice of each read: before asking ingest for it, and on the clock it was made at when it arrives.
 */
import type { ChileWallClock } from "./chileDate.js";
import { fintualMorningCarryPerFundUnresolved } from "./fintualCertV2Reconcile.js";
import { fintualEveningPollClock, fintualPriorEveningUnresolved, isFintualFundPublishDay, priorFintualPublishYmd } from "./fintualPublishDate.js";
import { isUserForcedSyncSourceStale } from "./globalSyncStale.js";
import type { GlobalSyncStateFile } from "./globalSyncState.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import { EVENING_PUBLISH_HOUR_CHILE } from "./publisherSchedule.js";

export type DueFintualGoalsPoll = {
  /** The clock the figures are judged on: the read's, or the evening it is a carry of. */
  pollCl: ChileWallClock;
  /** The evening a carry is for. */
  carryPollYmd: string | undefined;
};
export type FintualGoalsPoll = { due: false; why: string } | ({ due: true } & DueFintualGoalsPoll);

export function fintualGoalsPollAt(cl: ChileWallClock, state: GlobalSyncStateFile): FintualGoalsPoll {
  const preEvening = cl.hour < EVENING_PUBLISH_HOUR_CHILE;
  const carryOver =
    fintualPriorEveningUnresolved(cl, state) ||
    fintualMorningCarryPerFundUnresolved(cl, state) ||
    (preEvening && isUserForcedSyncSourceStale(state, "fintual"));
  if (preEvening && !carryOver) {
    return { due: false, why: `before ${EVENING_PUBLISH_HOUR_CHILE}:00 Chile; at ${cl.hour}:${String(cl.minute).padStart(2, "0")}` };
  }
  if (!carryOver && !isChileBusinessDay(cl.ymd) && !isFintualFundPublishDay(cl.ymd)) {
    return { due: false, why: `Chile non-business day ${cl.ymd}` };
  }
  const carryPollYmd = carryOver ? state.fintualLastCheckYmd ?? priorFintualPublishYmd(cl.ymd) ?? undefined : undefined;
  return { due: true, carryPollYmd, pollCl: preEvening && carryPollYmd ? fintualEveningPollClock(cl, carryPollYmd) : cl };
}
