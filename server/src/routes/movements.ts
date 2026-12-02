import { isHomeCurrency } from "../displayUnits.js";
import { valuationCurrency, valuationsAreAppraisals } from "../valuationValue.js";
import { accountKindSlugForAccountId } from "../accountBucket.js";
import { accountHasRole } from "../accountRoles.js";
/** Manual movement create, valuations upsert, aggregation cache clear. Split verbatim from index.ts; paths unchanged. */
import express from "express";
import { accountRowForId } from "../accountRowForMovement.js";
import { validateMovementCreate } from "../movementUnitsPolicy.js";
import { db } from "../db.js";
import { insertMovement } from "../movementWrites.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { supersedeImportedCheckingRowsForTransfer } from "../checkingTransferLegReconcile.js";
import { isCheckingLedgerAnchorNote } from "../checkingCartolaBalances.js";
import { guardCheckingLedgerWrite, type CheckingLedgerDrift } from "../checkingLedgerWriteGuard.js";
import { accountIdFromReq, parseBody } from "./shared.js";
import { InputError, writeHandler } from "../inputError.js";
import { recordHandEnteredCryptoMovementKind } from "../cryptoMovementKinds.js";
import {
  movementCreateBodySchema,
  optionAssignmentSchema,
  valuationUpsertSchema,
} from "nw-tracker-contracts/requests/movements";
import { cryptoEquityTickerForAccount } from "../cryptoValuation.js";
import { assignOptionContract } from "../optionAssignment.js";
import { isOptionContractAccount } from "../optionContracts.js";

/**
 * The ledger already disagreed with its cartolas before this write (not the write's doing):
 * reported beside the result, and logged.
 */
function driftField(drift: CheckingLedgerDrift[]): { checking_ledger_drift?: CheckingLedgerDrift[] } {
  if (drift.length === 0) return {};
  for (const d of drift) {
    console.warn(`account ${d.account_id}: the ledger disagrees with its cartolas (anchor on file ${d.stored_anchor_clp}, derived ${d.derived_anchor_clp})`);
  }
  return { checking_ledger_drift: drift };
}

export function registerMovementsRoutes(app: express.Express): void {
app.post("/api/accounts/:id/movements", writeHandler((req, res) => {
  const accountId = accountIdFromReq(req);
  const account = accountRowForId(accountId);
  if (!account) {
    res.status(404).json({ error: "Account not found." });
    return;
  }
  const validated = validateMovementCreate(account, parseBody(movementCreateBodySchema, req), accountId);
  if (!validated.ok) {
    res.status(validated.status).json({ error: validated.error });
    return;
  }
  if (validated.mode === "transfer") {
    // A coin account's tax lots read single-leg rows with their kind only (`loadCryptoTaxLotEvents`
    // throws on any transfer touching it): no transfer is written to a coin account.
    for (const end of [validated.from_account_id, validated.to_account_id]) {
      if (cryptoEquityTickerForAccount(end) != null) {
        throw new InputError(
          `account ${end} holds coin: its tax lots read single-leg rows only, so a transfer (a trade against cash included) cannot be written to it; a coin trade is the exchange's to import`
        );
      }
    }
    // The transfer, the bank rows it supersedes and the ledger check in one transaction: a hand
    // transfer that changes a balance a cartola on file states is refused (`checkingLedgerWriteGuard.ts`).
    const { result, drift } = guardCheckingLedgerWrite([validated.from_account_id, validated.to_account_id], validated.occurred_on, () => {
      const id = insertMovement({
        fromAccountId: validated.from_account_id,
        toAccountId: validated.to_account_id,
        amount: validated.amount,
        currency: validated.currency,
        counterAmount: validated.counter_amount,
        counterCurrency: validated.counter_currency,
        occurredOn: validated.occurred_on,
        note: validated.note,
        unitsDelta: validated.units_delta,
        counterUnitsDelta: validated.counter_units_delta,
        flowKind: validated.flow_kind,
      });
      // Reverse dedup: if a matching checking bank row was already imported, this transfer supersedes it.
      // Checking rows are CLP; a non-CLP transfer has no CLP leg to supersede.
      const superseded = isHomeCurrency(validated.currency)
        ? supersedeImportedCheckingRowsForTransfer(id, validated.from_account_id, validated.to_account_id, validated.amount, validated.occurred_on)
        : { removed_ids: [] as number[] };
      return { id, superseded };
    });
    res.status(201).json({
      id: result.id,
      from_account_id: validated.from_account_id,
      to_account_id: validated.to_account_id,
      units_delta: validated.units_delta,
      counter_units_delta: validated.counter_units_delta,
      flow_kind: validated.flow_kind,
      superseded_imported_checking_ids: result.superseded.removed_ids,
      ...driftField(drift),
    });
    return;
  }
  if (validated.mode === "brokerage") {
    // A coin movement (a coin account takes these kinds) records its tax-lot kind with it, in one
    // transaction (`recordHandEnteredCryptoMovementKind`); the position page and tax facts read it.
    const { id, crypto_kind } = db.transaction(() => {
      const id = insertMovement({
        accountId,
        amount: validated.amount,
        currency: validated.currency,
        occurredOn: validated.occurred_on,
        note: validated.note,
        unitsDelta: validated.units_delta,
        flowKind: validated.flow_kind,
      });
      return { id, crypto_kind: recordHandEnteredCryptoMovementKind(id) };
    })();
    res.status(201).json({
      id,
      units_delta: validated.units_delta,
      flow_kind: validated.flow_kind,
      ...(crypto_kind ? { crypto_kind } : {}),
    });
    return;
  }
  const { amount, currency, occurred_on, note, units_delta } = validated;
  const write = () => insertMovement({ accountId, amount, currency, occurredOn: occurred_on, note, unitsDelta: units_delta });
  // The anchor row itself is not judged against the anchor; any other movement on a cash cartola
  // account is refused when it changes a balance a cartola on file states.
  const { result: id, drift } = isCheckingLedgerAnchorNote(note) ? { result: write(), drift: [] } : guardCheckingLedgerWrite([accountId], occurred_on, write);
  res.status(201).json({ id, units_delta, ...driftField(drift) });
}));

/**
 * An option assignment or exercise on contract account `:id`: the `option_assign` row and the
 * share leg at the strike, written together (`optionAssignment.ts`).
 */
app.post("/api/accounts/:id/option-assignments", writeHandler((req, res) => {
  const accountId = accountIdFromReq(req);
  if (!isOptionContractAccount(accountId)) {
    res.status(404).json({ error: "Account is not an option contract." });
    return;
  }
  const body = parseBody(optionAssignmentSchema, req);
  try {
    const result = assignOptionContract({
      contract_account_id: accountId,
      stock_account_id: body.stock_account_id,
      cash_account_id: body.cash_account_id,
      occurred_on: body.occurred_on,
      contracts: body.contracts,
      note: body.note ?? null,
    });
    res.status(201).json(result);
  } catch (e) {
    const err = e as Error & { status?: number };
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(status).json({ error: err.message || "option assignment failed" });
  }
}));

app.get("/api/accounts/:id/valuations", (req, res) => {
  const id = accountIdFromReq(req);
  const rows = db
    .prepare(`SELECT id, as_of_date, value, currency FROM valuations WHERE account_id = ? ORDER BY as_of_date DESC`)
    .all(id) as { id: number; as_of_date: string; value: number; currency: string }[];
  // Each row in the currency it is stated in (a property's appraisals in UF).
  for (const r of rows) valuationCurrency(r.currency, "GET /valuations");
  res.json({ valuations: rows });
});

app.post("/api/accounts/:id/valuations", writeHandler((req, res) => {
  const accountId = accountIdFromReq(req);
  // Validated BEFORE the write: dates are compared lexically everywhere, so one malformed
  // as_of_date row poisons every on-or-before lookup for this account.
  const { as_of_date, value_clp } = parseBody(valuationUpsertSchema, req);
  // A property's valuations are its appraisals in UF (written with its payments), never pesos.
  if (valuationsAreAppraisals(accountKindSlugForAccountId(accountId) ?? "")) {
    res.status(400).json({ error: "a property's valuations are its UF appraisals; no peso valuations" });
    return;
  }
  // A mortgage has no stored valuations: the depto ledger values it from its payments.
  if (accountHasRole(accountId, "loan_of")) {
    res.status(400).json({ error: "a mortgage is valued from its payment ledger; no stored valuations" });
    return;
  }
  // Crypto is marked from units × close × fx only; a stored row would be read by nothing and
  // drift from the mark (the retired `crypto:apply-valuation` rows did).
  if (cryptoEquityTickerForAccount(accountId) != null) {
    res.status(400).json({ error: "crypto accounts are valued from their coin units; no stored valuations" });
    return;
  }
  db.prepare(
    `INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')
     ON CONFLICT(account_id, as_of_date) DO UPDATE SET value = excluded.value, currency = excluded.currency`
  ).run(accountId, as_of_date, value_clp);
  res.json({ ok: true });
}));

app.post("/api/panel/cache/aggregation/clear", (_req, res) => {
  clearAggregationCache();
  res.json({ ok: true });
});

/** Home/group card strip shape only (accounts + layout; no valuation TS). */
}
