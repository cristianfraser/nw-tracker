import type express from "express";
import type { CatalogBuyableFilter, CatalogMarketFilter } from "nw-tracker-contracts/dto";
import { buildBrokerCatalogIssuers } from "../brokerCatalogIssuers.js";
import { brokerFundNameAnswerSchema } from "nw-tracker-contracts/requests/brokerFundNames";
import { confirmBrokerFundName, listBrokerFundNames } from "../brokerFundNames.js";
import { InputError, writeHandler } from "../inputError.js";
import { parseBody } from "./shared.js";

const MARKETS: readonly CatalogMarketFilter[] = ["all", "US", "CL"];
const BUYABLE: readonly CatalogBuyableFilter[] = ["all", "buyable"];

function pick<T extends string>(raw: unknown, allowed: readonly T[], name: string): T {
  if (raw == null || raw === "") return allowed[0] as T;
  const hit = allowed.find((a) => a === raw);
  if (hit === undefined) throw new InputError(`${name} must be one of ${allowed.join(", ")}`);
  return hit;
}

/** The brokers' catalogs by issuer country and situs (`brokerCatalogIssuers.ts`). */
export function registerBrokerCatalogRoutes(app: express.Express): void {
  app.get("/api/broker-catalogs/issuers", (req, res) => {
    const market = pick(req.query.market, MARKETS, "market");
    const buyable = pick(req.query.buyable, BUYABLE, "buyable");
    res.json(buildBrokerCatalogIssuers({ market, buyable }));
  });
  // Which ticker each company name of a broker's mails is, and the person's answer to one (`brokerFundNames.ts`).
  app.get("/api/broker-fund-names", (_req, res) => {
    res.json(listBrokerFundNames());
  });
  app.put(
    "/api/broker-fund-names",
    writeHandler(async (req, res) => {
      res.json(await confirmBrokerFundName(parseBody(brokerFundNameAnswerSchema, req)));
    })
  );
}
