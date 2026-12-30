import { valuationCurrency, valuationsAreAppraisals } from "../valuationValue.js";
import { accountKindSlugForAccountId } from "../accountBucket.js";
import { accountHasRole } from "../accountRoles.js";
/** Manual movement create, the kinds of a savings account's rows, valuations upsert, aggregation cache clear. Split verbatim from index.ts; paths unchanged. */
import express from "express";
import { db } from "../db.js";
import { createMovementForAccount } from "../movementCreate.js";
import { movementWrite } from "../movementWrites.js";
import { accountIdFromReq, parseBody } from "./shared.js";
import { writeHandler } from "../inputError.js";
import {
  movementCreateBodySchema,
  savingsRowKindSchema,
  stateBonusAnswerSchema,
  valuationUpsertSchema,
} from "nw-tracker-contracts/requests/movements";
import { answerStateBonus, apvDepositsResponse } from "../stateBonuses.js";
import { savingsRowsResponse, setSavingsRowKind } from "../savingsRows.js";
import { cryptoEquityTickerForAccount } from "../cryptoValuation.js";

export function registerMovementsRoutes(app: express.Express): void {
app.post("/api/accounts/:id/movements", writeHandler((req, res) => {
  const accountId = accountIdFromReq(req);
  const body = parseBody(movementCreateBodySchema, req);
  const out = movementWrite(() => createMovementForAccount(accountId, body));
  if (!out.ok) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  res.status(201).json(out.body);
}));

app.get("/api/accounts/:id/savings-rows", writeHandler((req, res) => {
  res.json(savingsRowsResponse(accountIdFromReq(req)));
}));

app.put("/api/accounts/:id/savings-rows/:movementId", writeHandler((req, res) => {
  res.json(setSavingsRowKind(accountIdFromReq(req), Number(req.params.movementId), parseBody(savingsRowKindSchema, req).kind));
}));

app.get("/api/accounts/:id/state-bonus", (req, res) => {
  res.json(apvDepositsResponse(accountIdFromReq(req)));
});

app.put("/api/accounts/:id/state-bonus/:movementId", writeHandler((req, res) => {
  res.json(answerStateBonus(accountIdFromReq(req), Number(req.params.movementId), parseBody(stateBonusAnswerSchema, req).is_bonus));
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

/** Home/group card strip shape only (accounts + layout; no valuation TS). */
}
