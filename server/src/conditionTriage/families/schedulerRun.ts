/**
 * `scheduler-run:<job>` (docs/everything-attention-plan.md §2.1): a scheduled job whose runs fail.
 * Tier `rules`: its rule reads the failing run's stored error (`stackError.ts`). No run's error is
 * stored as structured data for this family, so every key falls to the «no coded rule fits» finding
 * until the scheduler keeps one.
 */
import { stackErrorFamily } from "./stackError.js";

export const schedulerRunFamily = stackErrorFamily(
  () => null,
  "The failing run's error as structured data (class, stack): the scheduler keeps it only in the notification's text, which no rule reads."
);
