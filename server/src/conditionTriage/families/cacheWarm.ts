/**
 * `cache-warm` (docs/everything-attention-plan.md §3.4): the cache warm has not completed. Tier
 * `rules`: its rule reads the warm's stored error (`stackError.ts`). The warm stores none as
 * structured data, so the key falls to the «no coded rule fits» finding until it does.
 */
import { stackErrorFamily } from "./stackError.js";

export const cacheWarmFamily = stackErrorFamily(
  () => null,
  "The failing warm's error as structured data (class, stack): it is kept only in the notification's text, which no rule reads."
);
