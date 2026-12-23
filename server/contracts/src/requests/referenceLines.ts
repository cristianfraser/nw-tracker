/** Request body of the chart reference line route (`server/src/routes/dashboard.ts`). */
import { z } from "zod";
import { currencyCodeSchema } from "../formats/schemas.js";

/** The charts that draw reference lines. */
export const CHART_REFERENCE_SURFACES = ["home.net_worth"] as const;
export type ChartReferenceSurface = (typeof CHART_REFERENCE_SURFACES)[number];

export const HOME_NET_WORTH_SURFACE: ChartReferenceSurface = "home.net_worth";

/**
 * `POST /api/dashboard/reference-lines`: a level in whole units of a currency. Which currencies
 * are loaded and whether the level is already drawn are the server's.
 */
export const chartReferenceLineCreateSchema = z.object({
  surface: z.enum(CHART_REFERENCE_SURFACES, { error: "surface is not a chart with reference lines" }),
  amount: z
    .number({ error: "amount must be a number" })
    .int("amount must be a whole number")
    .positive("amount must be positive")
    .max(1e12, "amount is too large"),
  currency: currencyCodeSchema,
});
export type ChartReferenceLineCreate = z.input<typeof chartReferenceLineCreateSchema>;
