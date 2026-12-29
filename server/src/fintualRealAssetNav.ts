/**
 * Fintual goal valuation for the evening poll: each goal's dated valuation, Fintual's OWN share
 * count per fund and the cash in transit, from the balances a goals read states (`broker.goals`;
 * ingest asks them of the site, `ingest/src/fintual/goalBalance.ts`).
 *
 * Valor cuota for the publish day = fund valuation ÷ Fintual's shares — never ÷ the ledger's
 * cuota count. The ledger lags Fintual whenever a retiro or a deposit is in transit: after a
 * retiro had sold its cuotas and before it was paid (so the ledger still held them),
 * dividing the post-sale valuation by the pre-sale count once wrote bars too low,
 * which then failed the goals-NAV reconcile and kept the source stale. The goals-API `nav`
 * still counts the payout (`pendingPaymentWithdrawalsAmount`), so ledger cuotas × true price
 * equals it by identity until the payout lands — the app keeps showing the money until then,
 * and the retiro transfer the «Pagamos tu retiro» mail synthesizes drops the cuotas on payday.
 *
 * History: publish date + cuota came from `GET /api/real_assets/:id(/days)` until those
 * endpoints moved behind a Bearer-JWT gateway (401 since 2026-09-14), then for one day from
 * the balance graph ÷ ledger cuotas (b1d2f8b). The official daily serie price is verified the
 * next day against the public endpoint (`src/fintualPublicSeriePrice.ts`), which lags a day
 * and so cannot serve the evening write itself.
 */
import type { ChileWallClock } from "./chileDate.js";
import { resolveFintualPublishYmd } from "./fintualPublishDate.js";
import { fintualGoalUnitsFromMovements } from "./fintualGoalUnits.js";
import { fintualCertGoalImportKeyById } from "./fintualCertV2.js";
import { db } from "./db.js";
import type { FintualGoalRow } from "./fintualGoalsSnapshot.js";

export type FintualGoalRowWithMatch = FintualGoalRow & { matchedNotes: string | null };

/** goals-API nav vs shares valuation + cash in transit: beyond this the identity broke. */
export const MISMATCH_CLP = 1;
/** Ledger cuotas vs Fintual's shares: beyond this the ledger is out of step with Fintual. */
export const SHARES_MISMATCH_UNITS = 0.001;

export type FintualGoalPendingBalance = {
  /** Deposits received, not yet converted into shares (the goals-API nav counts them). */
  fulfillmentDepositsClp: number;
  /** Withdrawals requested, shares not yet sold (still inside the shares valuation). */
  fulfillmentWithdrawalsClp: number;
  /** Withdrawals sold, cash not yet paid out (the goals-API nav still counts them). */
  paymentWithdrawalsClp: number;
};

export type FintualGoalFundShares = { ticker: string; shares: number; valuationClp: number };

export type FintualGoalAccruedBalance = {
  /** `investmentClosureDate` — the fund publish day the valuation is for. */
  closureYmd: string;
  accruedValuationClp: number;
  /** Σ portfolio shares valuation (user + state owned for APV-A). */
  sharesValuationClp: number;
  /** Per fund ticker, summed across the goal's portfolios. */
  funds: FintualGoalFundShares[];
  pending: FintualGoalPendingBalance;
};

export type FintualGoalFundPrice = {
  ticker: string;
  shares: number;
  valuationClp: number;
  fundPriceClp: number;
};

export type FintualGoalNavResolution = {
  row: FintualGoalRowWithMatch;
  goalsApiNavClp: number;
  /** Fintual's shares valuation for the publish day (null before 18:00, unmatched, or closure lag). */
  sharesValuationClp: number | null;
  appliedNavClp: number;
  /** Ledger cuotas (Σ movements on the v2 account) — the position the app shows. */
  units: number | null;
  /** Fintual's own share count for the fund on the publish day. */
  fintualShares: number | null;
  /** Valor cuota = fund valuation ÷ Fintual's shares (null: no shares, or closure lag). */
  fundPriceClp: number | null;
  pending: FintualGoalPendingBalance | null;
  /** goals-API nav ≠ shares valuation + cash in transit — the identity broke, inspect. */
  mismatch: boolean;
  /** Fintual's closure day is behind the publish day: no price written this poll (re-polled). */
  closureLagsPublish: boolean;
};

export type ResolveFintualGoalNavsResult = {
  resolutions: FintualGoalNavResolution[];
  /** Fund cuota publish date used for NAV and valuations (may be before or after the poll day). */
  publishYmd: string;
};

/**
 * The account of the certificado key a live goal is tracked on. A goal the app does not track
 * (`fintual_goals`) or whose account row is missing throws: nothing is priced by guess.
 */
export function certAccountIdForGoal(row: FintualGoalRowWithMatch): number {
  const key = fintualCertGoalImportKeyById(row.id);
  if (!key) {
    throw new Error(`Fintual goal ${row.id} has no certificado account: it is not a tracked goal (fintual_goals)`);
  }
  const acc = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(key) as { id: number } | undefined;
  if (!acc) throw new Error(`Fintual goal ${row.id}: no account carries ${key}`);
  return acc.id;
}

/**
 * The goal's single fund and its valor cuota = valuation ÷ Fintual's shares. Null for an empty
 * goal (no cuota to write); throws when the goal holds several funds — the app maps one fund
 * series per account, so a mixed goal cannot be priced without a model change.
 */
export function fintualGoalFundPrice(balance: FintualGoalAccruedBalance, ctx: string): FintualGoalFundPrice | null {
  const held = balance.funds.filter((f) => f.shares > 1e-9);
  if (held.length === 0) return null;
  if (held.length > 1) {
    throw new Error(
      `Fintual accrued balance (${ctx}): goal holds ${held.length} funds (${held.map((f) => f.ticker).join(", ")}) — one fund series per account`
    );
  }
  const f = held[0]!;
  if (!(f.valuationClp > 0)) {
    throw new Error(`Fintual accrued balance (${ctx}): ${f.ticker} has shares but no positive valuation`);
  }
  return { ...f, fundPriceClp: f.valuationClp / f.shares };
}

/** What `GET /api/goals` nav should read: the shares plus the cash in transit either way. */
export function expectedGoalsApiNavClp(balance: FintualGoalAccruedBalance): number {
  return expectedGoalsApiNavClpOf(balance.sharesValuationClp, balance.pending);
}

/** The same identity over a resolution's figures (`fintualGoalChecks.ts`). */
export function expectedGoalsApiNavClpOf(sharesValuationClp: number, pending: FintualGoalPendingBalance): number {
  return sharesValuationClp + pending.fulfillmentDepositsClp + pending.paymentWithdrawalsClp;
}

/** Ledger cuotas of the goal's certificado account (the account the fund_unit writer uses); null when it holds none. */
function ledgerUnitsForGoal(row: FintualGoalRowWithMatch): number | null {
  const u = fintualGoalUnitsFromMovements(certAccountIdForGoal(row));
  return u != null && Number.isFinite(u) && u > 0 ? u : null;
}

/**
 * Each tracked goal's publish-day valuation and valor cuota. `cl` is the clock the read is judged on:
 * from 18:00 Chile a goal is dated and priced by its accrued balance (`balanceOf`, which throws for one
 * that was not read — nothing is dated or priced by guess), before it by the list's value alone.
 */
export function resolveFintualGoalNavs(
  rows: FintualGoalRowWithMatch[],
  cl: ChileWallClock,
  balanceOf: (row: FintualGoalRowWithMatch) => FintualGoalAccruedBalance
): ResolveFintualGoalNavsResult {
  const balances = new Map<string, FintualGoalAccruedBalance>();
  let hasTodayInSeries = false;
  let latestClosureYmd: string | null = null;

  // Every goal here is tracked on a certificado account: one that is not stops the read before anything is written.
  for (const row of rows) certAccountIdForGoal(row);

  if (cl.hour >= 18) {
    for (const row of rows) {
      const balance = balanceOf(row);
      balances.set(row.id, balance);
      if (balance.closureYmd === cl.ymd) hasTodayInSeries = true;
      if (!latestClosureYmd || balance.closureYmd > latestClosureYmd) latestClosureYmd = balance.closureYmd;
    }
  }

  const publishYmd = resolveFintualPublishYmd(cl, {
    hasTodayInSeries,
    lastDayDate: latestClosureYmd,
  });

  const out: FintualGoalNavResolution[] = [];
  for (const row of rows) {
    const balance = balances.get(row.id);
    // A web goal's NAV is its own balance, asked for by its id: the list's figure is matched to the
    // goal by a second list, where a goal without an entry reads as zero.
    const goalsApiNavClp = row.navFromWeb === true && balance ? balance.accruedValuationClp : row.navClp;
    let sharesValuationClp: number | null = null;
    let units: number | null = null;
    let fintualShares: number | null = null;
    let fundPriceClp: number | null = null;
    let pending: FintualGoalPendingBalance | null = null;
    let mismatch = false;
    let closureLagsPublish = false;

    if (balance) {
      if (balance.closureYmd > publishYmd) {
        throw new Error(
          `Fintual: goal ${row.id} (${row.name}) closure day ${balance.closureYmd} is after the resolved publish day ${publishYmd}`
        );
      }
      closureLagsPublish = balance.closureYmd < publishYmd;
      pending = balance.pending;
      units = ledgerUnitsForGoal(row);
      if (!closureLagsPublish) {
        sharesValuationClp = balance.sharesValuationClp;
        const fund = fintualGoalFundPrice(balance, `${row.id} ${row.name}`);
        if (fund) {
          fintualShares = fund.shares;
          fundPriceClp = fund.fundPriceClp;
        }
        mismatch = row.navFromWeb !== true && Math.abs(goalsApiNavClp - expectedGoalsApiNavClp(balance)) > MISMATCH_CLP;
      }
    }

    out.push({
      row: { ...row, navClp: sharesValuationClp ?? goalsApiNavClp },
      goalsApiNavClp,
      sharesValuationClp,
      appliedNavClp: sharesValuationClp ?? goalsApiNavClp,
      units,
      fintualShares,
      fundPriceClp,
      pending,
      mismatch,
      closureLagsPublish,
    });
  }

  return { resolutions: out, publishYmd };
}

function formatUnits(n: number): string {
  return n.toLocaleString("es-CL", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
}

/**
 * One log line per goal worth a human's eye: the nav identity broke, the ledger's cuotas differ
 * from Fintual's shares (expected while cash is in transit, a missing movement otherwise), or
 * Fintual's closure day lagged the publish day. Null when nothing is notable.
 */
export function describeFintualGoalResolution(r: FintualGoalNavResolution): string | null {
  if (r.closureLagsPublish) {
    return `${r.row.name}: Fintual closure day lags the publish day — no valor cuota written this poll`;
  }
  const parts: string[] = [];
  if (r.mismatch && r.sharesValuationClp != null && r.pending) {
    parts.push(
      `goals API $${formatClp(r.goalsApiNavClp)} ≠ shares $${formatClp(r.sharesValuationClp)}` +
        ` + pending deposits $${formatClp(r.pending.fulfillmentDepositsClp)}` +
        ` + pending payout $${formatClp(r.pending.paymentWithdrawalsClp)}`
    );
  }
  if (r.units != null && r.fintualShares != null && Math.abs(r.units - r.fintualShares) > SHARES_MISMATCH_UNITS) {
    const inTransit = goalCashInTransit(r);
    parts.push(
      `ledger cuotas ${formatUnits(r.units)} vs Fintual ${formatUnits(r.fintualShares)}` +
        (inTransit && r.pending
          ? ` (cash in transit: payout $${formatClp(r.pending.paymentWithdrawalsClp)}, deposits $${formatClp(r.pending.fulfillmentDepositsClp)})`
          : " (no cash in transit — the ledger is out of step with Fintual)")
    );
  }
  if (parts.length === 0) return null;
  const price = r.fundPriceClp != null ? ` · valor cuota ${formatUnits(r.fundPriceClp)}` : "";
  return `${r.row.name}: ${parts.join(" · ")}${price}`;
}

/** Cash moving between the goal and the bank: Fintual's shares and the ledger may differ meanwhile. */
export function goalCashInTransit(r: FintualGoalNavResolution): boolean {
  return r.pending != null && (r.pending.paymentWithdrawalsClp > 0 || r.pending.fulfillmentDepositsClp > 0);
}

export function formatClp(n: number): string {
  return Math.round(n).toLocaleString("es-CL");
}
