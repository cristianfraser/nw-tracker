/** Request body of `PUT /api/dashboard/clocks` (`server/src/routes/dashboard.ts`). */
import { z } from "zod";

/** The most clocks a person keeps. */
export const DASHBOARD_CLOCKS_MAX = 12;

/**
 * One clock of the full ordered list. `id` names an existing row to keep (else a new row); the time
 * zone (an IANA name) and the market (a `markets` id) are checked by the server against what it knows.
 */
export const dashboardClockInputSchema = z.object({
  id: z.number().int().positive().optional(),
  label: z.string().trim().min(1).max(60),
  time_zone: z.string().trim().min(1).max(64),
  market_id: z.string().min(1).nullable(),
  shown: z.boolean(),
});

/** `PUT /api/dashboard/clocks`: the whole list, in display order; rows not named are removed. */
export const dashboardClocksPutSchema = z.object({
  clocks: z.array(dashboardClockInputSchema).max(DASHBOARD_CLOCKS_MAX),
});
export type DashboardClocksPut = z.input<typeof dashboardClocksPutSchema>;
