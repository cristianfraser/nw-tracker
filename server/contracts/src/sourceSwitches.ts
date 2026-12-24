import { z } from "zod";

/**
 * The sources an installation switches on or off in `npm run setup` (ingest's `cfraser/setup.json`),
 * in the order the wizard asks about them: the mail inboxes, then each site the tracker signs in to.
 */
export const SOURCE_IDS = ["mail", "santander", "lider", "fintual", "racional", "afp-uno", "afc", "buk", "metlife"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

const sourceIdSchema = z.enum(SOURCE_IDS);

/**
 * Every source's switch as a run report states it (`source_switches`): true only for a source the
 * person answered yes to. An installation with no setup file sends none.
 */
export const sourceSwitchesSchema = z.record(sourceIdSchema, z.boolean());
export type SourceSwitches = z.infer<typeof sourceSwitchesSchema>;

export { sourceIdSchema };
