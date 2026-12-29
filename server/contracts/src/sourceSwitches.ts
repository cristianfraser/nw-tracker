import { z } from "zod";
import { INGEST_API_PATH } from "./envelope.js";

/**
 * The sources an installation switches on or off in `npm run setup` (ingest's `cfraser/setup.json`),
 * in the order the wizard asks about them: the mail inboxes, then each site the tracker signs in to.
 */
export const SOURCE_IDS = ["mail", "santander", "lider", "fintual", "racional", "afp-uno", "afc", "buk", "metlife", "buda"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

const sourceIdSchema = z.enum(SOURCE_IDS);

/**
 * Every source's switch as ingest reports it (`source_switches`): true only for a source the person
 * answered yes to. An installation with no setup file leaves it out, and every source of it is on.
 */
export const sourceSwitchesSchema = z.record(sourceIdSchema, z.boolean());
export type SourceSwitches = z.infer<typeof sourceSwitchesSchema>;

/** What the ingest service sends when it starts, before any run states the switches, and answers when the server asks. */
export const sourceSwitchesReportSchema = z.object({ source_switches: sourceSwitchesSchema.optional() }).strict();
export type SourceSwitchesReport = z.infer<typeof sourceSwitchesReportSchema>;

/** Where the service reports them (`POST`). */
export const INGEST_SOURCE_SWITCHES_API_PATH = `${INGEST_API_PATH}/source-switches`;

/** Where the service answers them, read from the file at that moment (`GET`): the server asks before it decides what a run reads. */
export const FEEDER_SOURCE_SWITCHES_PATH = "/source-switches";

export { sourceIdSchema };
