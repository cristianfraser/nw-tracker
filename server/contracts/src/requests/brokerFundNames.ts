/** Request bodies of the broker fund-name routes (`server/src/routes/brokerCatalogs.ts`). */
import { z } from "zod";
import { BROKER_CATALOG_BROKERS } from "../kinds/brokerCatalog.js";
import { requiredText } from "./fields.js";

/** `PUT /api/broker-fund-names`: the person's answer to which ticker a broker's company name is. */
export const brokerFundNameAnswerSchema = z
  .object({
    broker: z.enum(BROKER_CATALOG_BROKERS),
    /** The name as the broker prints it. */
    name: requiredText("name is required"),
    symbol: requiredText("symbol is required")
      .toUpperCase()
      .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9.\-]{0,14}$/, "symbol must be a ticker (letters, digits, «.» or «-»)")),
  })
  .strict();

export type BrokerFundNameAnswerInput = z.input<typeof brokerFundNameAnswerSchema>;
