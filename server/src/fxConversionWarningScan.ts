import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { loadMergedDepositInflowEvents } from "./accountDeposits.js";

import { dashboardBucketForAssetGroupSlug } from "./assetGroupTree.js";
import { db } from "./db.js";
import { loadEquityBrokerageCapitalSortFlows } from "./equityBrokerageCapitalFlows.js";
import { flowEventInUnit, hasStoredRates } from "./rates.js";

function listDepositFlowAccountIds(): number[] {
  const rows = db
    .prepare(
      `SELECT a.id AS account_id, g.slug AS bucket_slug
       FROM accounts a
       JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE COALESCE(a.exclude_from_group_totals, 0) = 0`
    )
    .all() as
 { account_id: number; bucket_slug: string }[];
  return rows
    // Accounts of the net-worth buckets (null: liabilities, unplaced groups).
    .filter((r) => dashboardBucketForAssetGroupSlug(r.bucket_slug) != null)
    .map((r) => r.account_id);
}

function listBrokerageEquityMtmAccountIds(): number[] {
  return db
    .prepare(
      `SELECT id FROM accounts
       WHERE equity_ticker IS NOT NULL AND TRIM(equity_ticker) != ''
         AND COALESCE(exclude_from_group_totals, 0) = 0`
    )
    .all()
    .map((r) => (r as { id: number }).id);
}

/**
 * Populate conversion warnings for Rates FX coverage banner. Before the first market sync no flow converts, and
 * the coverage says so by itself; a dollar series that starts after a flow still throws.
 */
export function runFxConversionWarningScan(): void {
  if (!hasStoredRates(HOME_CURRENCY, "usd")) return;
  const depositIds = listDepositFlowAccountIds();
  const eventsByAccount = loadMergedDepositInflowEvents(depositIds);
  for (const events of eventsByAccount.values()) {
    for (const e of events) {
      if (e.amt === 0) continue;
      flowEventInUnit(e, "usd");
    }
  }

  const mtmIds = listBrokerageEquityMtmAccountIds();
  loadEquityBrokerageCapitalSortFlows(mtmIds);
}
