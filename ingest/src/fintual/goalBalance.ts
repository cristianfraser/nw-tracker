/**
 * One Fintual goal's "latest accrued balance": its dated valuation, Fintual's own share count per fund
 * and the cash in transit, as the site's page of the goal asks for them. What a valor cuota is made of,
 * and why never of the ledger's cuotas: `server/src/fintualRealAssetNav.ts`.
 */
import type { BrokerGoalBalance, FintualGoalKind } from "nw-tracker-contracts";

const ACCRUED_BALANCE_FIELDS: Record<
  FintualGoalKind,
  { root: string; idArg: string; invested: string; pending: string; portfolios: string[] }
> = {
  apv_a: {
    root: "clApvAGoalLatestAccruedBalance",
    idArg: "apvAGoalId",
    invested: "apvAGoalInvestedBalance",
    pending: "apvAGoalPendingBalance",
    // APV-A splits the goal into the user's own shares and the state bonus shares.
    portfolios: ["userOwnedPortfolioInvestedBalance", "stateOwnedPortfolioInvestedBalance"],
  },
  apv_b: {
    root: "clApvBGoalLatestAccruedBalance",
    idArg: "apvBGoalId",
    invested: "apvBGoalInvestedBalance",
    pending: "apvBGoalPendingBalance",
    portfolios: ["portfolioInvestedBalance"],
  },
  reserve: {
    root: "clReserveLatestAccruedBalance",
    idArg: "reserveId",
    invested: "reserveInvestedBalance",
    pending: "reservePendingBalance",
    portfolios: ["portfolioInvestedBalance"],
  },
  goal: {
    root: "clGoalLatestAccruedBalance",
    idArg: "goalId",
    invested: "goalInvestedBalance",
    pending: "goalPendingBalance",
    portfolios: ["portfolioInvestedBalance"],
  },
};

const PORTFOLIO_SELECTION =
  "{ closureDate portfolioSharesBalance { sharesValuationAmount" +
  " sharesBreakdown { sharesQuantity ticker } tickerValuationAmountsBreakdown { amount ticker } } }";

/**
 * The site's per-goal-family "latest accrued balance" query (what `GoalShowData` /
 * `ReserveShowData` / `ApvAGoalShowData` read), aliased so one parser serves every kind:
 * `balance.closureDate` is the fund publish day, `balance.invested.pN` the goal's portfolios
 * with Fintual's own `sharesQuantity` per ticker, `balance.pending` the cash in transit.
 */
export function goalAccruedBalanceQuery(kind: FintualGoalKind): { operationName: string; query: string } {
  const f = ACCRUED_BALANCE_FIELDS[kind];
  const operationName = "NwTrackerGoalAccruedBalance";
  const portfolios = f.portfolios.map((name, i) => ` p${i}: ${name} ${PORTFOLIO_SELECTION}`).join("");
  const query =
    `query ${operationName}($id: ID!) {` +
    ` balance: ${f.root}(${f.idArg}: $id) {` +
    ` calculatedAt closureDate: investmentClosureDate accruedValuationAmount` +
    ` invested: ${f.invested} { closureDate sharesValuationAmount${portfolios} }` +
    ` pending: ${f.pending} { pendingFulfillmentDepositsAmount` +
    ` pendingFulfillmentWithdrawalsAmount pendingPaymentWithdrawalsAmount }` +
    ` } }`;
  return { operationName, query };
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function num(v: unknown, what: string, ctx: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) {
    throw new Error(`Fintual accrued balance (${ctx}): ${what} is not a number (${String(v)})`);
  }
  return n;
}

function obj(v: unknown, what: string, ctx: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new Error(`Fintual accrued balance (${ctx}): ${what} missing from the response`);
  }
  return v as Record<string, unknown>;
}

/**
 * Parse one `goalAccruedBalanceQuery` response. Throws on any shape violation — a schema move
 * on Fintual's side must fail the poll, never write a guessed price.
 */
export function parseFintualGoalAccruedBalance(data: unknown, ctx: string): BrokerGoalBalance {
  const balance = obj(obj(data, "data", ctx).balance, "balance", ctx);
  const closureYmd = typeof balance.closureDate === "string" ? balance.closureDate : "";
  if (!YMD_RE.test(closureYmd)) {
    throw new Error(`Fintual accrued balance (${ctx}): investmentClosureDate is not YYYY-MM-DD (${String(balance.closureDate)})`);
  }
  const invested = obj(balance.invested, "invested balance", ctx);
  if (typeof invested.closureDate === "string" && invested.closureDate !== closureYmd) {
    throw new Error(
      `Fintual accrued balance (${ctx}): invested closureDate ${invested.closureDate} ≠ investmentClosureDate ${closureYmd}`
    );
  }
  const sharesValue = num(invested.sharesValuationAmount, "invested.sharesValuationAmount", ctx);

  const byTicker = new Map<string, { shares: number; value: number }>();
  let portfolios = 0;
  for (const key of Object.keys(invested).sort()) {
    if (!/^p\d+$/.test(key)) continue;
    const portfolio = invested[key];
    if (portfolio == null) continue; // a family without that portfolio (e.g. no state bonus)
    const po = obj(portfolio, `portfolio ${key}`, ctx);
    portfolios += 1;
    if (typeof po.closureDate === "string" && po.closureDate !== closureYmd) {
      throw new Error(
        `Fintual accrued balance (${ctx}): portfolio ${key} closureDate ${po.closureDate} ≠ ${closureYmd}`
      );
    }
    const psb = obj(po.portfolioSharesBalance, `portfolio ${key} sharesBalance`, ctx);
    const sharesBreakdown = psb.sharesBreakdown;
    const valuationBreakdown = psb.tickerValuationAmountsBreakdown;
    if (!Array.isArray(sharesBreakdown) || !Array.isArray(valuationBreakdown)) {
      throw new Error(`Fintual accrued balance (${ctx}): portfolio ${key} breakdowns are not arrays`);
    }
    const valuationByTicker = new Map<string, number>();
    for (const entry of valuationBreakdown) {
      const e = obj(entry, `portfolio ${key} valuation entry`, ctx);
      const ticker = typeof e.ticker === "string" ? e.ticker.trim() : "";
      if (!ticker) throw new Error(`Fintual accrued balance (${ctx}): valuation entry without ticker`);
      if (valuationByTicker.has(ticker)) {
        throw new Error(`Fintual accrued balance (${ctx}): duplicate valuation ticker ${ticker}`);
      }
      valuationByTicker.set(ticker, num(e.amount, `valuation amount of ${ticker}`, ctx));
    }
    for (const entry of sharesBreakdown) {
      const e = obj(entry, `portfolio ${key} shares entry`, ctx);
      const ticker = typeof e.ticker === "string" ? e.ticker.trim() : "";
      if (!ticker) throw new Error(`Fintual accrued balance (${ctx}): shares entry without ticker`);
      const shares = num(e.sharesQuantity, `sharesQuantity of ${ticker}`, ctx);
      if (shares < 0) throw new Error(`Fintual accrued balance (${ctx}): negative shares for ${ticker}`);
      const value = valuationByTicker.get(ticker);
      if (value == null) {
        throw new Error(`Fintual accrued balance (${ctx}): shares of ${ticker} carry no valuation entry`);
      }
      valuationByTicker.delete(ticker);
      const acc = byTicker.get(ticker) ?? { shares: 0, value: 0 };
      acc.shares += shares;
      acc.value += value;
      byTicker.set(ticker, acc);
    }
    if (valuationByTicker.size > 0) {
      throw new Error(
        `Fintual accrued balance (${ctx}): valuation without shares for ${[...valuationByTicker.keys()].join(", ")}`
      );
    }
  }
  if (portfolios === 0) throw new Error(`Fintual accrued balance (${ctx}): no portfolio balance in the response`);

  const pending = obj(balance.pending, "pending balance", ctx);
  return {
    closure_ymd: closureYmd,
    accrued_value: num(balance.accruedValuationAmount, "accruedValuationAmount", ctx),
    shares_value: sharesValue,
    funds: [...byTicker]
      .map(([ticker, v]) => ({ ticker, shares: v.shares, value: v.value }))
      .sort((a, b) => a.ticker.localeCompare(b.ticker)),
    pending: {
      deposits: num(pending.pendingFulfillmentDepositsAmount, "pendingFulfillmentDepositsAmount", ctx),
      withdrawals_to_sell: num(pending.pendingFulfillmentWithdrawalsAmount, "pendingFulfillmentWithdrawalsAmount", ctx),
      withdrawals_to_pay: num(pending.pendingPaymentWithdrawalsAmount, "pendingPaymentWithdrawalsAmount", ctx),
    },
  };
}
