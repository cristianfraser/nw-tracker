import type express from "express";
import type { CatalogBuyableFilter, CatalogMarketFilter } from "nw-tracker-contracts/dto";
import { buildBrokerCatalogIssuers } from "../brokerCatalogIssuers.js";
import { InputError } from "../inputError.js";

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
}
