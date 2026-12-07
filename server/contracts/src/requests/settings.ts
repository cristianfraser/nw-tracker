/** Request bodies of the display settings routes (`server/src/routes/market.ts`). */
import { z } from "zod";

/** `PUT /api/settings/off-hours-prices`: read NYSE stocks at their latest off-hours trade (docs/off-hours-prices-plan.md). */
export const offHoursPricesSettingSchema = z.object({
  enabled: z.boolean({ error: "enabled must be true or false" }),
});
export type OffHoursPricesSetting = z.input<typeof offHoursPricesSettingSchema>;
