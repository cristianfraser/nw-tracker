/** Request body of the hosted demo's click log (`POST /api/usage/interactions`, `server/src/routes/usage.ts`). */
import { z } from "zod";
import { DEMO_INTERACTION_NAME, DEMO_INTERACTIONS_MAX_BATCH } from "../dto/apiConstants.js";


const name = z.string().regex(DEMO_INTERACTION_NAME, { error: "not an interaction name" }).nullable();

export const demoInteractionsSchema = z.object({
  events: z
    .array(
      z
        .object({ path: z.string(), section: name, control: name })
        .refine((e) => e.section != null || e.control != null, { error: "a click needs a section or a control" })
    )
    .min(1)
    .max(DEMO_INTERACTIONS_MAX_BATCH),
});
export type DemoInteraction = z.output<typeof demoInteractionsSchema>["events"][number];
