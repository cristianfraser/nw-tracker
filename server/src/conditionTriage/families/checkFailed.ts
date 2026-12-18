/**
 * `check-failed:<check>[:<part>]` (docs/everything-attention-plan.md §2.3): a check that could not
 * run. Tier `rules`: its rule reads the check's stored error (`stackError.ts`). No check stores its
 * error as structured data, so every key falls to the «no coded rule fits» finding until one does.
 */
import { stackErrorFamily } from "./stackError.js";

export const checkFailedFamily = stackErrorFamily(
  () => null,
  "The check's error as structured data (class, stack): it is kept only in the notification's text, which no rule reads."
);
