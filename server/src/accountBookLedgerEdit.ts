/**
 * Accounts whose balance is stored in `valuations` (book snapshots) with CLP flows in
 * `movements` — not MTM, cartola, cert import, or brokerage flow_kind ledgers.
 */

import { accountBucketKindSlug } from "./accountBucket.js";
import { accountUsesEquityMtm } from "./brokerageEquityMtm.js";
import { accountUsesCryptoMtm } from "./cryptoValuation.js";
import { accountProfileOptional } from "./accountProfile.js";
import { isMovementBalanceCashCategory } from "./movementBalanceCashAccounts.js";
import { accountUsesForeignCashFlowKinds } from "./accountForeignCashFlows.js";
import { accountRowForId } from "./accountRowForMovement.js";
import { HOUSING_SAVINGS_KIND } from "./interestParts.js";
import { movementCreateSchemaForAccount } from "./movementUnitsPolicy.js";

export type BookLedgerEditSchema = {
  valuations: true;
  /** `interest_parts`: a credit may be typed as the bank's interest or its inflation adjustment. */
  movements: { units_delta: "optional"; interest_parts: boolean };
};

export function bookLedgerEditSchemaForAccount(accountId: number): BookLedgerEditSchema | null {
  if (!Number.isFinite(accountId) || accountId <= 0) return null;
  const account = accountRowForId(accountId);
  if (!account) return null;

  const kind = accountBucketKindSlug(account.bucket_slug);
  if (kind === "afp") return null;
  if (isMovementBalanceCashCategory(kind)) return null;
  if (accountUsesForeignCashFlowKinds({ bucket_slug: account.bucket_slug })) return null;
  if (kind === "credit_card") return null;
  if (kind === "property" || kind === "mortgage") return null;
  // A fund held in cuotas (the `fintual_goal` role): its value is cuotas × the valor cuota, not a stored balance.
  if (accountProfileOptional(accountId)?.quantity.kind === "fintual_goal") return null;
  if (accountUsesEquityMtm(accountId)) return null;
  if (accountUsesCryptoMtm(accountId)) return null;

  const schema = movementCreateSchemaForAccount(account);
  if (!schema || schema.ledger !== "movements") return null;
  if (schema.brokerage_flow_kinds?.length) return null;
  if (schema.units_delta === "required") return null;

  return {
    valuations: true,
    movements: { units_delta: "optional", interest_parts: kind === HOUSING_SAVINGS_KIND },
  };
}
