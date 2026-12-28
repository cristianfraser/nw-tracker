/** Account CRUD, colors, portfolio groups, detail bundle, monthly performance. Split verbatim from index.ts; paths unchanged. */
import { movementWrite } from "../movementWrites.js";
import express from "express";
import { accountBucketSlug, placeAccount, removeAccountPlacement } from "../accountPlacement.js";
import { isResolvablePortfolioGroupSlug } from "../portfolioGroupTree.js";
import { syncEquityEodFromYahoo } from "../equityEodSync.js";
import {
  createPanelAccount,
  registerPanelAccountInstrument,
  updatePanelAccount,
} from "../createPanelAccount.js";
import {
  bareAccountCreateSchema,
  checkingLedgerAnchorPutSchema,
  colorPatchSchema,
  excludeFromGroupTotalsPatchSchema,
  panelAccountCreateSchema,
  panelAccountUpdateSchema,
  portfolioGroupBasketPatchSchema,
  positionOpeningHoldingPutSchema,
  recolorDefaultsSchema,
  cashOpeningBalancePutSchema,
} from "nw-tracker-contracts/requests/accounts";
import { InputError, writeHandler } from "../inputError.js";
import { accountRowColorFields } from "../accountDrawnColors.js";
import { applyRecolor, recolorPreview } from "../recolorDefaults.js";
import { assignDefaultAccountColor } from "../defaultColors.js";
import { updateAccountColorRgb, updateLiabilityGroupColorRgb, updatePortfolioGroupBasket, updatePortfolioGroupColorRgb } from "../entityColors.js";
import { updateAccountExcludeFromGroupTotals } from "../accountExcludeFromGroupTotals.js";
import { accountCashCurrency } from "../cashCurrency.js";
import { accountProfile } from "../accountProfile.js";
import { db } from "../db.js";
import { monthlyPerfForAccountDisplay } from "../detalleDailyChainedPct.js";
import { listPortfolioGroupAccountsForApi } from "../portfolioGroupAccountsApi.js";
import { cachedAccountDetailBundle } from "../accountDetailBundle.js";
import { deptoPrepayBlockForBenchmark } from "../deptoGlance.js";
import { getBenchmark } from "../benchmarkLevels.js";
import { accountHasRole } from "../accountRoles.js";
import { HeavyWork, timeHeavy, timeHeavyAsync } from "../heavyWork.js";
import { clearCheckingLedgerAnchor, upsertCheckingLedgerAnchor } from "../checkingCartolaBalances.js";
import { getCheckingCartolaMonths } from "../checkingCartolaMonthSummary.js";
import { buildCheckingStatement, CHECKING_STATEMENT_KINDS, isCheckingPageAccount } from "../checkingStatement.js";
import { ccGroupLanesResponse } from "../ccGroupLanes.js";
import { creditCardGroupLedgerResponse } from "../creditCardGroupLedger.js";
import { MortgageLedgerNeedsAccountError, mortgageGroupLedgerResponse } from "../mortgageGroupLedger.js";
import { accountIdFromReq, parseBody, queryChoice } from "./shared.js";
import { reportPositionOpeningsOfAccount } from "../positionOpeningCondition.js";
import { positionOpeningCurrency, removePositionOpeningByHand, supplyPositionOpeningByHand } from "../positionOpeningHoldings.js";
import { positionOpeningHoldingDto } from "../positionOpeningView.js";
import { reportCashOpeningsOfAccount } from "../cashOpeningCondition.js";
import { removeCashOpeningByHand, supplyCashOpeningByHand } from "../cashOpeningBalances.js";
import { cashOpeningBalanceDto } from "../cashOpeningView.js";
import { HOME_CURRENCY, requestDisplayUnit } from "../displayUnits.js";

/**
 * The currency a money ledger's own movements are in: pesos for a cartola checking ledger and a
 * peso ledger, its own for a foreign cash ledger; null for an account whose quantity is not money
 * itself (shares, cuotas, a card, a book mark). Read from the account profile's quantity source.
 */
function accountLedgerCurrency(accountId: number): string | null {
  const q = accountProfile(accountId).quantity;
  if (q.kind === "checking_ledger" || q.kind === "clp_ledger") return HOME_CURRENCY;
  if (q.kind === "foreign_ledger") return q.currency;
  return null;
}

export function registerAccountsRoutes(app: express.Express): void {
app.get("/api/accounts", async (req, res) => {
  const portfolioGroupSlug =
    typeof req.query.portfolio_group === "string" ? req.query.portfolio_group.trim() : "";
  if (portfolioGroupSlug) {
    if (!isResolvablePortfolioGroupSlug(portfolioGroupSlug)) {
      res.status(400).json({ error: "unknown portfolio_group" });
      return;
    }
    // The rows carry no money: any display unit is accepted (validated) and changes nothing.
    requestDisplayUnit(req.query, { surface: "/api/accounts" });
    const rows = await listPortfolioGroupAccountsForApi(portfolioGroupSlug);
    res.json({ accounts: rows });
    return;
  }

  const rows = db
    .prepare(
      `SELECT a.id, a.name, a.notes, a.created_at, a.exclude_from_group_totals, a.color_rgb,
              g.slug AS bucket_slug, g.label AS bucket_label
       FROM accounts a
       INNER JOIN asset_groups g ON g.id = a.asset_group_id
       ORDER BY g.sort_order, a.id, a.name`
    )
    .all() as ({ id: number; color_rgb: string | null } & Record<string, unknown>)[];
  // A cash ledger's currency (`cashCurrency.ts`), null for any other account: what a trade form
  // offers as settlement accounts and labels the amount with. `ledger_currency` also covers the
  // checking ledgers: what a cash form offers as the other account of a transfer or a conversion.
  res.json({
    accounts: rows.map((r) => ({
      ...r,
      ...accountRowColorFields(r.id, r.color_rgb),
      cash_currency: accountCashCurrency(r.id),
      ledger_currency: accountLedgerCurrency(r.id),
    })),
  });
});

app.post("/api/accounts", writeHandler(async (req, res) => {
  // The panel's create names the account's type under `account`; without it, a bare account.
  if (typeof req.body === "object" && req.body !== null && "account" in req.body) {
    const body = parseBody(panelAccountCreateSchema, req);
    try {
      await registerPanelAccountInstrument(body);
      const result = createPanelAccount(body);
      if (result.ticker) {
        await syncEquityEodFromYahoo([result.ticker]);
      }
      res.status(201).json(result);
    } catch (e) {
      const err = e as Error & { status?: number };
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      res.status(status).json({ error: err.message || "create account failed" });
    }
    return;
  }

  const { asset_group_id, name, notes } = parseBody(bareAccountCreateSchema, req);
  const id = db.transaction(() => {
    const r = db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, notes) VALUES (?, ?, ?)`
      )
      .run(asset_group_id, name, notes ?? null);
    const created = Number(r.lastInsertRowid);
    assignDefaultAccountColor(db, created);
    // An account a bucket of the net-worth tree holds takes its place with the insert (no boot places it).
    if (accountBucketSlug(created) != null) placeAccount(created);
    return created;
  })();
  res.status(201).json({ id });
}));

app.delete("/api/accounts/:id", (req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const exists = db.prepare(`SELECT 1 AS o FROM accounts WHERE id = ?`).get(id) as { o: number } | undefined;
  if (!exists) {
    res.status(404).json({ error: "account not found" });
    return;
  }
  try {
    // Its place in the tree goes with it (one transaction: a refused delete keeps the placement).
    const r = db.transaction(() => {
      removeAccountPlacement(id);
      return db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    })();
    res.json({ ok: true, deleted: r.changes });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.toLowerCase().includes("foreign key")) {
      res.status(409).json({
        error:
          "cannot delete account with linked records (movements, valuations, or related references)",
      });
      return;
    }
    throw e;
  }
});

app.patch("/api/accounts/:id", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const body = parseBody(panelAccountUpdateSchema, req);
  try {
    const result = updatePanelAccount(id, body);
    res.json(result);
  } catch (e) {
    const err = e as Error & { status?: number };
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(status).json({ error: err.message || "update account failed" });
  }
}));

app.patch("/api/accounts/:id/color", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const body = parseBody(colorPatchSchema, req);
  const updated = updateAccountColorRgb(id, body.color_rgb);
  if (!updated) {
    const exists = db.prepare(`SELECT 1 AS o FROM accounts WHERE id = ?`).get(id) as { o: number } | undefined;
    if (!exists) {
      res.status(404).json({ error: "account not found" });
      return;
    }
    res.status(400).json({ error: "invalid color_rgb" });
    return;
  }
  res.json(updated);
}));

/** What new default colours would change, given the older rows ticked. Changes nothing. */
app.post("/api/colors/recolor-preview", writeHandler((req, res) => {
  res.json(recolorPreview(parseBody(recolorDefaultsSchema, req)));
}));

app.post("/api/colors/recolor", writeHandler((req, res) => {
  res.json(applyRecolor(parseBody(recolorDefaultsSchema, req)));
}));

app.patch("/api/accounts/:id/exclude-from-group-totals", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const body = parseBody(excludeFromGroupTotalsPatchSchema, req);
  const updated = updateAccountExcludeFromGroupTotals(id, body.exclude_from_group_totals);
  if (!updated) {
    res.status(404).json({ error: "account not found" });
    return;
  }
  res.json(updated);
}));

app.patch("/api/portfolio-groups/:slug/color", writeHandler((req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  if (!slug) {
    res.status(400).json({ error: "slug required" });
    return;
  }
  const body = parseBody(colorPatchSchema, req);
  const updated = updatePortfolioGroupColorRgb(slug, body.color_rgb);
  if (!updated) {
    const exists = db
      .prepare(`SELECT 1 AS o FROM portfolio_groups WHERE slug = ?`)
      .get(slug) as { o: number } | undefined;
    if (!exists) {
      res.status(404).json({ error: "portfolio group not found" });
      return;
    }
    res.status(400).json({ error: "invalid color_rgb" });
    return;
  }
  res.json(updated);
}));

app.patch("/api/portfolio-groups/:slug/basket", writeHandler((req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  const body = parseBody(portfolioGroupBasketPatchSchema, req);
  const updated = updatePortfolioGroupBasket(slug, body.basket);
  if (!updated) {
    res.status(404).json({ error: "portfolio group not found" });
    return;
  }
  res.json(updated);
}));

app.patch("/api/liability-groups/:slug/color", writeHandler((req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  const body = parseBody(colorPatchSchema, req);
  const exists = db.prepare(`SELECT 1 AS o FROM liability_groups WHERE slug = ?`).get(slug) as { o: number } | undefined;
  if (!exists) {
    res.status(404).json({ error: "liability group not found" });
    return;
  }
  const updated = updateLiabilityGroupColorRgb(slug, body.color_rgb);
  if (!updated) {
    res.status(400).json({ error: "invalid color_rgb" });
    return;
  }
  res.json(updated);
}));

app.get("/api/portfolio-groups/:slug/cc-ledger", (req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  if (!slug || !isResolvablePortfolioGroupSlug(slug)) {
    res.status(404).json({ error: "portfolio group not found" });
    return;
  }
  const unit = requestDisplayUnit(req.query, { surface: "/api/portfolio-groups/:slug/cc-ledger" });
  res.json(timeHeavy(`${HeavyWork.ccGroupLedger} ${slug} ${unit}`, () => creditCardGroupLedgerResponse(slug, unit)));
});

app.get("/api/portfolio-groups/:slug/cc-lanes", (req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  if (!slug || !isResolvablePortfolioGroupSlug(slug)) {
    res.status(404).json({ error: "portfolio group not found" });
    return;
  }
  const unit = requestDisplayUnit(req.query, { surface: "/api/portfolio-groups/:slug/cc-lanes" });
  res.json(timeHeavy(`${HeavyWork.ccGroupLanes} ${slug} ${unit}`, () => ccGroupLanesResponse(slug, unit)));
});

app.get("/api/portfolio-groups/:slug/mortgage-ledger", (req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  if (!slug || !isResolvablePortfolioGroupSlug(slug)) {
    res.status(404).json({ error: "portfolio group not found" });
    return;
  }
  const loanRaw = req.query.account_id;
  let loanAccountId: number | undefined;
  if (loanRaw != null) {
    loanAccountId = Number(loanRaw);
    if (!Number.isInteger(loanAccountId) || loanAccountId <= 0) {
      res.status(400).json({ error: "invalid account_id" });
      return;
    }
  }
  try {
    res.json(mortgageGroupLedgerResponse(slug, loanAccountId));
  } catch (e) {
    if (!(e instanceof MortgageLedgerNeedsAccountError)) throw e;
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/accounts/:id/detail-bundle", async (req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const unit = requestDisplayUnit(req.query, { surface: "/api/accounts/:id/detail-bundle" });
  const granularity = queryChoice(req, res, "granularity", ["monthly", "daily"] as const, "monthly");
  if (granularity == null) return;
  const payload = await timeHeavyAsync(`${HeavyWork.accountDetailBundle} ${id} ${unit} ${granularity}`, () =>
    cachedAccountDetailBundle(id, unit, granularity)
  );
  if (!payload) {
    res.status(404).json({ error: "account not found" });
    return;
  }
  res.json(payload);
});

/**
 * `?benchmark=<slug>&unit=<core currency>`: the mortgage payments list's prepaid-vs-invested block
 * for a benchmark other than the bundle's default (`deptoGlance.ts`). `null` body: no payment above
 * the minimum. Apart from the bundle so a benchmark change refetches only this block.
 */
app.get("/api/accounts/:id/depto-prepayments", (req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const slug = typeof req.query.benchmark === "string" ? req.query.benchmark : "";
  if (!getBenchmark(slug)) {
    res.status(400).json({ error: "unknown benchmark" });
    return;
  }
  if (!accountHasRole(id, "loan_of")) {
    res.status(400).json({ error: "not a mortgage account" });
    return;
  }
  const unit = requestDisplayUnit(req.query, { surface: "/api/accounts/:id/depto-prepayments" });
  res.json(deptoPrepayBlockForBenchmark(id, slug, unit));
});

/** The account's monthly performance rows (`monthlyPerfForAccountDisplay`: the series its dashboard card sums, each month's % compounded from the daily returns; not persisted). */
app.get("/api/accounts/:id/performance-monthly", (req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const unit = requestDisplayUnit(req.query, { surface: "/api/accounts/:id/performance-monthly" });
  const payload = monthlyPerfForAccountDisplay(id, unit);
  if (!payload) {
    res.status(404).json({ error: "account not found" });
    return;
  }
  res.json(payload);
});

/** A checking page account's statement: whole months, newest first, each row with the balance after it (`checkingStatement.ts`). */
app.get("/api/accounts/:id/checking-statement", (req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  if (!isCheckingPageAccount(id)) {
    res.status(400).json({ error: "account is not a cash ledger (a checking account, a broker's cash, a foreign-currency account)" });
    return;
  }
  const before = req.query.before;
  if (before !== undefined && (typeof before !== "string" || !/^\d{4}-\d{2}$/.test(before))) {
    res.status(400).json({ error: "before must be YYYY-MM" });
    return;
  }
  const kindFilter = queryChoice(
    req,
    res,
    "kind",
    ["all", ...CHECKING_STATEMENT_KINDS] as const,
    "all"
  );
  if (kindFilter == null) return;
  const q = req.query.q;
  if (q !== undefined && typeof q !== "string") {
    res.status(400).json({ error: "q must be a string" });
    return;
  }
  const hideOwn = queryChoice(req, res, "hide_own", ["0", "1"] as const, "0");
  if (hideOwn == null) return;
  res.json(
    buildCheckingStatement(id, {
      before: before as string | undefined,
      kind: kindFilter === "all" ? undefined : kindFilter,
      q: q || undefined,
      hideOwn: hideOwn === "1",
    })
  );
});

/** Cuenta corriente: per-cartola month totals from `checking_cartola_imports` + movements. */
app.put("/api/accounts/:id/checking-ledger-anchor", writeHandler((req, res) => {
  const accountId = accountIdFromReq(req);
  if (!Number.isFinite(accountId) || accountId <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  const payload = getCheckingCartolaMonths(accountId);
  if (!payload) {
    res.status(400).json({ error: "account is not a cash cartola account (cuenta corriente or cuenta vista)" });
    return;
  }
  const body = parseBody(checkingLedgerAnchorPutSchema, req);
  if (body.clear === true) {
    movementWrite(() => clearCheckingLedgerAnchor(accountId));
    res.json({
      ledger_anchor: null,
      cartola_derived_anchor: getCheckingCartolaMonths(accountId)?.cartola_derived_anchor ?? null,
    });
    return;
  }
  // The schema states both when `clear` is not set.
  const saved = movementWrite(() => upsertCheckingLedgerAnchor(accountId, {
    amount_clp: Math.round(body.amount_clp!),
    occurred_on: body.occurred_on!,
  }));
  if (!saved) {
    res.status(400).json({ error: "no cartola saldo final to anchor against" });
    return;
  }
  res.json({
    ledger_anchor: saved,
    cartola_derived_anchor: getCheckingCartolaMonths(accountId)?.cartola_derived_anchor ?? null,
  });
}));

  /** A stock position's shares held before its first document, by hand (`positionOpeningHoldings.ts`). */
  app.put("/api/accounts/:id/opening-holding", writeHandler((req, res) => {
    const accountId = accountIdFromReq(req);
    if (!Number.isFinite(accountId) || accountId <= 0) throw new InputError("invalid account id");
    const body = parseBody(positionOpeningHoldingPutSchema, req);
    movementWrite(() => supplyPositionOpeningByHand(accountId, {
      units: body.units,
      acquired_on: body.acquired_on,
      cost: body.cost ?? null,
      cost_currency: body.cost != null ? positionOpeningCurrency(accountId) : null,
    }));
    reportPositionOpeningsOfAccount(accountId);
    res.json({ opening_holding: positionOpeningHoldingDto(accountId) });
  }));

  app.delete("/api/accounts/:id/opening-holding", writeHandler((req, res) => {
    const accountId = accountIdFromReq(req);
    if (!Number.isFinite(accountId) || accountId <= 0) throw new InputError("invalid account id");
    movementWrite(() => removePositionOpeningByHand(accountId));
    reportPositionOpeningsOfAccount(accountId);
    res.json({ opening_holding: positionOpeningHoldingDto(accountId) });
  }));

  /** A broker cash account's balance held before its first document, by hand (`cashOpeningBalances.ts`). */
  app.put("/api/accounts/:id/opening-balance", writeHandler((req, res) => {
    const accountId = accountIdFromReq(req);
    if (!Number.isFinite(accountId) || accountId <= 0) throw new InputError("invalid account id");
    const body = parseBody(cashOpeningBalancePutSchema, req);
    movementWrite(() => supplyCashOpeningByHand(accountId, { amount: body.amount, acquired_on: body.acquired_on ?? null, cost: body.cost ?? null }));
    reportCashOpeningsOfAccount(accountId);
    res.json({ opening_balance: cashOpeningBalanceDto(accountId) });
  }));

  app.delete("/api/accounts/:id/opening-balance", writeHandler((req, res) => {
    const accountId = accountIdFromReq(req);
    if (!Number.isFinite(accountId) || accountId <= 0) throw new InputError("invalid account id");
    movementWrite(() => removeCashOpeningByHand(accountId));
    reportCashOpeningsOfAccount(accountId);
    res.json({ opening_balance: cashOpeningBalanceDto(accountId) });
  }));
}
