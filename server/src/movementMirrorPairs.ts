/**
 * Historical mirror-pair candidates: two single-leg `movements` rows on different accounts,
 * opposite directions, one currency and the same amount to that currency's coin, with the inflow
 * 0–5 days after the outflow —
 * two legs of one internal move recorded before the single-row transfer model existed
 * (`from_account_id`/`to_account_id`, see movementTransfer.ts). Candidates are reviewed in
 * the panel (/panel/mirror-pairs) and either converted into one transfer row
 * (movementMirrorConvert.ts) or rejected (movement_mirror_pair_rejections, permanent).
 *
 * Pairing mirrors resolveInternalNetWorthTransfers (flowsDepositsReconciliation.ts): greedy
 * 1:1, closest first (`closeness`). Confidence "high" (batch-approvable) requires a unique match in both
 * directions, the legs inside the cartola business-day window (bankDateMatchesTransferDate —
 * so converting cannot duplicate on a cartola re-import), and no month straddle (converting moves
 * the later leg's money into the earlier month in every display, which deserves a look). A
 * straddle is never blocked: each deleted leg's date stays as the transfer's bank posting on its
 * account (`movement_bank_postings`), which is what the cartola checks read. An ambiguous
 * candidate lists the competing legs (`out_alternatives` / `in_alternatives`) and any of them
 * converts in its place (`resolveMirrorPairRef`): amount and date cannot tell same-day siblings
 * apart, so the greedy pick between them is an id order, never evidence.
 *
 * Between two accounts of one bank the bank's own print decides before amount and day
 * (`ownTraspasoEvidence.ts`): a traspaso it prints on both sides is a pair whatever else has its amount
 * nearby; two rows it does not print as one are never "high". A line that names someone else
 * (`mirrorCounterparts.ts`) is no pair of the account it does not name, unless a person linked the two.
 * A line of fewer pesos than a term deposit's row may be what its renewal added or took out ({@link differencePairs}).
 * Which candidates convert by themselves, `automaticMirrorSettle.ts` says.
 *
 * Scope (2026-07, user-decided; any currency since 2026-11-12): plain pairs in one currency, corriente↔vista pairs, and fund↔checking
 * pairs where exactly one leg carries cuotas (`units_delta` moves onto the transfer row —
 * cuota readers already add transferLegUnitsThroughDate on top of the account_id ledger).
 * AFP/AFC *inflows* are excluded (funded from pre-tax payroll, never from checking); deposits
 * already explained by deposit links (`flow_links`) stay excluded (the link records the relation and
 * gastos categorization keys off the checking row); so are credits the user classified as income
 * and checking debits the user categorized as spending (structured evidence the row is not one
 * leg of a move between own accounts). A debit a person linked to a deposit is that deposit's money: it competes with
 * no other row, and is listed, blocked, against an inflow nothing else could be, so the person can take the link back.
 */
import { minorAmountSql } from "./moneySql.js";
import { movementNotAnchorSql } from "./flows/flowEvidence.js";
import { FLOW_CATEGORIES_SQL } from "./flows/flowCategories.js";
import { PAYROLL_FUNDED_KINDS, TERM_DEPOSIT_KIND, UNEMPLOYMENT_FUND_KIND } from "./accountProfile.js";
import { daysBetweenIso } from "nw-tracker-contracts";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { movementFlowId, movementIdOnFlowOfKey } from "./flows/flowIdentity.js";
import { mirrorLegFlowsConflict } from "./flows/mirrorLegFlows.js";
import type { ShownName } from "nw-tracker-contracts/dto/flows";
import type { MirrorPairBlockedReason } from "nw-tracker-contracts/dto/mirrors";
import { cartolaRowPurchaseKey } from "./bankRowFacts.js";
import { checkingMovementPurchaseKey } from "./expenseKeys.js";
import { EXPENSE_KEY_PREFIXES } from "./expenseKeys.js";
import { bankLineDays } from "./bankLineDay.js";
import { bankDateMatchesTransferDate } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { FLOW_PARTS_BY_LINE_SQL } from "./flows/flowParts.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { bankPrintedText, counterpartReader, type CounterpartReader } from "./mirrorCounterparts.js";
import { mirrorLegName } from "./mirrorLegName.js";
import { ownTraspasoEvidence } from "./ownTraspasoEvidence.js";
import { EXPENSE_DEPOSIT_LINKS_SQL } from "./flows/flowLinks.js";
import { isForeignCashAccountIn } from "./cashCurrency.js";
import { handLinksOfDebits } from "./flows/debitClaims.js";
import { handDepositLinks } from "./handDepositLinks.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import { HOUSING_SAVINGS_KIND, MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { CLASSIFIED_AS_INCOME_SQL } from "./outsideDeposits.js";
import { compareSameDay } from "./sameDayOrder.js";
import { termDepositFitReader, type LegTransfer, type TermDepositFit, type TermDepositFitReader } from "./termDepositLines.js";
import { unemploymentFundBankRowIds } from "./unemploymentFundBankRows.js";

export type MirrorLegDto = {
  movement_id: number;
  account_id: number;
  account_name: string;
  kind_slug: string | null;
  occurred_on: string;
  /** Signed in `currency` (an outflow negative, an inflow positive). */
  amount: number;
  currency: string;
  units_delta: number | null;
  /** What names the row (`mirrorLegName.ts`); null when nothing describes it. */
  name: ShownName | null;
};

/**
 * Another leg that could take one side of an ambiguous pair (same amount, inside the pairing
 * window). The reviewer sees it beside the greedy pick and may convert it instead.
 */
export type MirrorPairAlternative = {
  leg: MirrorLegDto;
  gap_days: number;
  within_business_day_window: boolean;
  month_straddle: boolean;
};

export type MirrorPairCandidate = {
  out: MirrorLegDto;
  in: MirrorLegDto;
  gap_days: number;
  /** Legs within `[priorChileBusinessDay(in date), in date]` — the cartola re-import dedupe window. */
  within_business_day_window: boolean;
  /**
   * One leg lives on a month-bucket account (cuenta_ahorro_vivienda): its `occurred_on` is a
   * conventional month-end, so the pairing window is the whole month (± a week across the
   * boundary) instead of the day-gap rule, and the converted transfer keeps the *real-day*
   * (checking) leg's date.
   */
  month_precision: boolean;
  month_straddle: boolean;
  /**
   * Pair comes from an existing deposit link (auto/manual gastos match) rather
   * than the date/amount heuristic — the link *is* the evidence, so no window applies. The
   * link row cascades away when the deposit leg is deleted at conversion.
   */
  linked: boolean;
  /** The link is one a person made: the pair is answered, whatever months its legs are in. */
  linked_by_hand: boolean;
  /** The bank prints both legs as one traspaso of the client's (`ownTraspasoEvidence.ts`): its competitors by amount do not count. */
  own_traspaso: boolean;
  /** One bank lists both legs and does not print them as one traspaso of the client's. */
  bank_prints_apart: boolean;
  /** Eligible non-rejected inflows this outflow could claim (computed before greedy consumption). */
  out_candidate_count: number;
  in_candidate_count: number;
  /** Other outflows that could pair with this inflow, and other inflows for this outflow. */
  out_alternatives: MirrorPairAlternative[];
  in_alternatives: MirrorPairAlternative[];
  confidence: "high" | "ambiguous";
  /**
   * The whole row the deposit's leg is a part of, when the line is only what a term deposit's renewal added or took out
   * (`termDepositDifferences.ts`): the leg states the line's pesos, and the rest stays in the account.
   */
  renewed_amount: number | null;
  /**
   * Set when the legs' flows cannot become one transfer's (`mirrorLegFlowsConflict`): the panel
   * shows the pair apart and the conversion refuses it until the user removes one of the two.
   */
  blocked_reason: MirrorPairBlockedReason | null;
  /** The deposits a person linked the outflow to, when that is what blocks the pair (`linked_to_other_deposit`). */
  hand_linked_deposits: MirrorLegDto[];
};

export type RejectedMirrorPair = {
  out: MirrorLegDto;
  in: MirrorLegDto;
  created_at: string;
};

/** Inflow on or after the outflow (causal order), at most this many calendar days later. */
export const MIRROR_PAIR_MAX_DAY_GAP = MATCH_WINDOWS.mirror_pair.daysAfter;


/**
 * Expense categories that do not say an outflow was spent: no category, «unclassified»,
 * «deposits» (paid into an investment account), the internal-transfer category and «no_cuenta».
 * A checking debit filed under any other category (a per-purchase category or a category split)
 * was spent, so it cannot be one leg of a transfer between own accounts.
 */
const NON_SPENDING_CATEGORY_SLUGS = ["unclassified", "deposits", "checking_internal_transfer", "no_cuenta"];

export type EligibleLegRow = {
  id: number;
  account_id: number;
  account_name: string;
  occurred_on: string;
  /** Signed in `currency`: an outflow negative, an inflow positive. */
  amount: number;
  currency: string;
  units_delta: number | null;
  note: string | null;
  /** What the row states it is, on an account whose peso rows state it ({@link accountStatesLegKinds}). */
  stated_kind?: "deposit" | "withdrawal" | null;
  /** The automatic transfer this leg already is, when a settle judges it again: the row itself is gone. */
  transfer?: LegTransfer;
};

/** Buda wallet and coin rows (`buda_wallet_movement_kinds`, `crypto_movement_kinds`), never a transfer leg. */
const NOT_BUDA_ROW_SQL = `NOT EXISTS (SELECT 1 FROM buda_wallet_movement_kinds b WHERE b.movement_id = m.id)
         AND NOT EXISTS (SELECT 1 FROM crypto_movement_kinds c WHERE c.movement_id = m.id)`;

/** A peso row's kinds that can be a transfer leg; the account decides whether a stated one is ({@link kindIsLegOnItsAccount}). */
const LEG_KIND_SQL = `(m.flow_kind IS NULL OR m.flow_kind IN ('deposit', 'withdrawal'))`;

/**
 * Whether a peso account's rows state what they are, so `deposit` and `withdrawal` prove a transfer leg: a
 * savings account (`savingsRows.ts`) and a broker's peso cash, whose form asks for the kind. Not a peso
 * account under Checking, whose rows are the bank's.
 */
function accountStatesLegKinds(accountId: number): boolean {
  const kind = accountKindSlugForAccountId(accountId);
  return kind === HOUSING_SAVINGS_KIND || (kind === "clp" && !listMovementBalanceCashAccountIds().includes(accountId));
}

function kindIsLegOnItsAccount(r: EligibleLegRow): boolean {
  return r.stated_kind == null || accountStatesLegKinds(r.account_id);
}

/**
 * Legs eligible for pairing. Pesos: single-leg rows with no flow_kind (the sign is the direction),
 * optionally carrying cuotas, and the `deposit` / `withdrawal` rows of an account whose rows state their
 * kind ({@link accountStatesLegKinds}). Another currency: single-leg `deposit` / `withdrawal` rows (a foreign
 * row carries its direction in `flow_kind`, its amount positive) on a cash ledger held in that
 * currency, with no units — a dollar or euro checking account and its savings account, each
 * listing one move before the transfer model; a units row there (a 401(k) contribution) is no
 * cash. Every other flow_kind is excluded (brokerage, conversions and cash semantics must not be
 * rewritten — an `fx_purchase` credit is a conversion's arrival, never one leg of a move between
 * own accounts, and an undo could not tell it from a `deposit`), and so are anchor/opening calibration rows, rows already explained by a link (a
 * `funded_deposit` flow link), a payroll liquidación (payroll_work_earnings — income by
 * construction, never a transfer leg), a credit the user classified as income, and Buda buffer
 * rows (budaWallet.ts). Amounts come back signed in the row's currency. `matched`: with the deposits the app itself
 * linked, for the matcher that makes those links again.
 */
function loadEligibleLegs(matched = false): EligibleLegRow[] {
  const shared = `m.account_id IS NOT NULL
         AND m.amount_minor != 0
         AND ${movementNotAnchorSql("m")}
         AND ${NOT_BUDA_ROW_SQL}
         AND NOT EXISTS (SELECT 1 FROM ${EXPENSE_DEPOSIT_LINKS_SQL} l WHERE l.deposit_movement_id = m.id${matched ? " AND l.link_source <> 'auto'" : ""})
         AND NOT EXISTS (SELECT 1 FROM payroll_work_earnings p WHERE p.movement_id = m.id)
         AND NOT EXISTS (${CLASSIFIED_AS_INCOME_SQL})`;
  const pesos = (
    db
      .prepare(
        `SELECT m.id, m.account_id, a.name AS account_name, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, m.units_delta, m.note,
                m.flow_kind AS stated_kind
         FROM movements m
         JOIN accounts a ON a.id = m.account_id
         WHERE m.currency = '${HOME_CURRENCY}' AND ${LEG_KIND_SQL} AND ${shared}
         ORDER BY m.occurred_on, m.id`
      )
      .all() as EligibleLegRow[]
  ).filter(kindIsLegOnItsAccount);
  const foreign = (
    db
      .prepare(
        `SELECT m.id, m.account_id, a.name AS account_name, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, m.units_delta, m.note,
                m.flow_kind
         FROM movements m
         JOIN accounts a ON a.id = m.account_id
         WHERE m.currency != '${HOME_CURRENCY}' AND m.counter_currency IS NULL
           AND m.flow_kind IN ('deposit', 'withdrawal')
           AND (m.units_delta IS NULL OR m.units_delta = 0)
           AND ${shared}
         ORDER BY m.occurred_on, m.id`
      )
      .all() as (EligibleLegRow & { flow_kind: "deposit" | "withdrawal" })[]
  )
    .filter((r) => isForeignCashAccountIn(r.account_id, r.currency))
    .map(({ flow_kind, ...r }) => ({ ...r, amount: flow_kind === "withdrawal" ? -Math.abs(r.amount) : Math.abs(r.amount) }));
  // The credit's own link leaves it out above; the withdrawal's leaves it out here.
  const answered = new Set([...handReturnLinks().map((l) => l.withdrawal_movement_id), ...(db.prepare(`SELECT m.id FROM flow_cash_withdrawals c JOIN movements m ON m.flow_id = c.flow_id`).pluck().all() as number[])]);
  return [...pesos, ...foreign]
    .filter((r) => !answered.has(r.id))
    .sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.id - b.id);
}

/**
 * Checking debits the user categorized as spending: the per-purchase category is keyed by the
 * debit's purchase key (the key the gastos view writes it under), a category split by the movement.
 */
function loadSpendingCategorizedOutflowIds(
  outs: readonly EligibleLegRow[],
  checkingIds: ReadonlySet<number>
): Set<number> {
  const ph = NON_SPENDING_CATEGORY_SLUGS.map(() => "?").join(",");
  const spendingKeys = new Set(
    (
      db
        .prepare(
          `SELECT u.purchase_key FROM ${FLOW_CATEGORIES_SQL} u
           JOIN cc_expense_categories c ON c.id = u.category_id
           WHERE u.purchase_key LIKE 'checking-%' AND c.slug NOT IN (${ph})`
        )
        .all(...NON_SPENDING_CATEGORY_SLUGS) as { purchase_key: string }[]
    ).map((r) => r.purchase_key)
  );
  const splitIds = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT s.line_id FROM ${FLOW_PARTS_BY_LINE_SQL} s
           JOIN cc_expense_categories c ON c.id = s.category_id
           WHERE s.source = 'checking' AND c.slug NOT IN (${ph})`
        )
        .all(...NON_SPENDING_CATEGORY_SLUGS) as { line_id: number }[]
    ).map((r) => r.line_id)
  );
  const ids = new Set<number>();
  for (const out of outs) {
    if (!checkingIds.has(out.account_id)) continue;
    const key = cartolaRowPurchaseKey(out.id, out.account_id) ?? checkingMovementPurchaseKey(out.id);
    if (spendingKeys.has(key) || splitIds.has(out.id)) ids.add(out.id);
  }
  return ids;
}

function loadRejectedPairKeys(): Set<string> {
  const rows = db
    .prepare(`SELECT out_movement_id, in_movement_id FROM movement_mirror_pair_rejections`)
    .all() as { out_movement_id: number; in_movement_id: number }[];
  return new Set(rows.map((r) => `${r.out_movement_id}|${r.in_movement_id}`));
}

function monthKey(ymd: string): string {
  return ymd.slice(0, 7);
}

/** Days either side of the month boundary a month-precision leg may reach into. */
export const MIRROR_MONTH_PRECISION_BOUNDARY_DAYS = MATCH_WINDOWS.mirror_month_precision_boundary.daysAfter;

/** Month-bucket kinds whose movements carry a conventional month-end date, not a real day. */
export function mirrorLegIsMonthPrecision(kindSlug: string | null): boolean {
  return kindSlug != null && MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(kindSlug);
}

function prevMonthKey(mk: string): string {
  const [y, m] = mk.split("-").map(Number);
  const d = new Date(Date.UTC(y!, m! - 2, 1));
  return d.toISOString().slice(0, 7);
}

function nextMonthKey(mk: string): string {
  const [y, m] = mk.split("-").map(Number);
  const d = new Date(Date.UTC(y!, m!, 1));
  return d.toISOString().slice(0, 7);
}

function lastDayOfMonth(mk: string): number {
  const [y, m] = mk.split("-").map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate();
}

/**
 * Pairing window when at least one leg is month-precision (cuenta de ahorro: the sheet records
 * only mm-yyyy; movements are dated the conventional month-end). A deposit recorded in month mm
 * may have been funded during mm or at the very end of mm−1; a retiro recorded in mm may land on
 * checking during mm or the first days of mm+1. Both-legs-month-precision requires the same month.
 */
function monthPrecisionPairAllowed(
  out: { occurred_on: string },
  inn: { occurred_on: string },
  outMonthPrecision: boolean,
  inMonthPrecision: boolean
): boolean {
  const outMk = monthKey(out.occurred_on);
  const inMk = monthKey(inn.occurred_on);
  if (outMonthPrecision && inMonthPrecision) return outMk === inMk;
  if (inMonthPrecision) {
    if (outMk === inMk) return true;
    if (outMk !== prevMonthKey(inMk)) return false;
    const outDay = Number(out.occurred_on.slice(8, 10));
    return outDay > lastDayOfMonth(outMk) - MIRROR_MONTH_PRECISION_BOUNDARY_DAYS;
  }
  if (inMk === outMk) return true;
  if (inMk !== nextMonthKey(outMk)) return false;
  return Number(inn.occurred_on.slice(8, 10)) <= MIRROR_MONTH_PRECISION_BOUNDARY_DAYS;
}

function legHasUnits(leg: { units_delta: number | null }): boolean {
  return leg.units_delta != null && Number.isFinite(leg.units_delta) && leg.units_delta !== 0;
}

export function toLegDto(row: EligibleLegRow, kindSlug: string | null): MirrorLegDto {
  return {
    movement_id: row.id,
    account_id: row.account_id,
    account_name: row.account_name,
    kind_slug: kindSlug,
    occurred_on: row.occurred_on,
    amount: row.amount,
    currency: row.currency,
    units_delta: row.units_delta,
    name: mirrorLegName(row),
  };
}

/** Whether an eligible leg may participate as outflow / inflow (shared with conversion validation). */
export function mirrorLegDirectionAllowed(
  kindSlug: string | null,
  _note: string | null,
  direction: "out" | "in"
): boolean {
  // State-bonus rows carry a flow_kind of their own and so are already excluded by loadEligibleLegs; no note check is needed here.
  if (direction === "in") {
    if (kindSlug != null && PAYROLL_FUNDED_KINDS.has(kindSlug)) return false;
  }
  return true;
}

export type LinkedLegPair = { out: EligibleLegRow; in: EligibleLegRow; link_source: "auto" | "manual" };

/**
 * Pairs already established by the gastos matcher: 1:1 `funded_deposit` links (auto or
 * manual) whose `checking-cartola:` purchase key resolves to a real checking outflow of the
 * same rounded amount as the deposit. These deposits are excluded from the heuristic pool
 * (the link already explains them), but the known pairing converts directly. Links with no real
 * outflow row, and partial/multi allocations (they cannot become one 1:1 transfer), are skipped.
 */
export function collectLinkedLegPairs(): LinkedLegPair[] {
  const rows = db
    .prepare(
      `SELECT purchase_key, deposit_movement_id, link_source
       FROM ${EXPENSE_DEPOSIT_LINKS_SQL}
       WHERE link_source IN ('auto', 'manual')
         AND substr(purchase_key, 1, length(@prefix)) = @prefix
       ORDER BY link_order`
    )
    .all({ prefix: EXPENSE_KEY_PREFIXES.checking_cartola }) as { purchase_key: string; deposit_movement_id: number; link_source: "auto" | "manual" }[];
  const byKey = new Map<string, number>();
  const byDeposit = new Map<number, number>();
  for (const r of rows) {
    byKey.set(r.purchase_key, (byKey.get(r.purchase_key) ?? 0) + 1);
    byDeposit.set(r.deposit_movement_id, (byDeposit.get(r.deposit_movement_id) ?? 0) + 1);
  }
  const depositStmt = db.prepare(
    `SELECT m.id, m.account_id, a.name AS account_name, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, m.units_delta, m.note, m.flow_kind AS stated_kind
     FROM movements m JOIN accounts a ON a.id = m.account_id
     WHERE m.id = ? AND m.account_id IS NOT NULL
       AND ${LEG_KIND_SQL} AND m.currency = '${HOME_CURRENCY}' AND ${minorAmountSql("m.amount_minor", "m.currency")} > 0
       AND ${NOT_BUDA_ROW_SQL}
       AND NOT EXISTS (SELECT 1 FROM payroll_work_earnings p WHERE p.movement_id = m.id)
       AND NOT EXISTS (${CLASSIFIED_AS_INCOME_SQL})`
  );
  const outMetaStmt = db.prepare(
    `SELECT m.id, m.account_id, a.name AS account_name, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, m.units_delta, m.note, m.flow_kind AS stated_kind
     FROM movements m JOIN accounts a ON a.id = m.account_id
     WHERE m.id = ? AND ${LEG_KIND_SQL} AND m.currency = '${HOME_CURRENCY}' AND ${minorAmountSql("m.amount_minor", "m.currency")} < 0`
  );
  const pairs: LinkedLegPair[] = [];
  for (const r of rows) {
    // Only clean 1:1 links: one deposit per outflow key and one key per deposit.
    if ((byKey.get(r.purchase_key) ?? 0) !== 1) continue;
    if ((byDeposit.get(r.deposit_movement_id) ?? 0) !== 1) continue;
    const keyAccountId = Number(r.purchase_key.split(":")[1]);
    if (!Number.isInteger(keyAccountId) || keyAccountId <= 0) continue;
    const outId = movementIdOnFlowOfKey(r.purchase_key, keyAccountId);
    if (outId == null) continue;
    const out = outMetaStmt.get(outId) as EligibleLegRow | undefined;
    const inn = depositStmt.get(r.deposit_movement_id) as EligibleLegRow | undefined;
    if (!out || !inn || !kindIsLegOnItsAccount(out) || !kindIsLegOnItsAccount(inn)) continue;
    if (Math.round(Math.abs(out.amount)) !== Math.round(inn.amount)) continue;
    // A wire sent back to the account it left (`handReturnLinks.ts`): no transfer is from an account to itself.
    if (out.account_id === inn.account_id) continue;
    pairs.push({ out, in: inn, link_source: r.link_source });
  }
  return pairs;
}

export type PairingContext = {
  /** The outflows no person linked to a deposit. */
  outs: EligibleLegRow[];
  /** The ones a person did. */
  handLinkedOuts: EligibleLegRow[];
  ins: EligibleLegRow[];
  /** {@link ins} by movement, with the deposits the app linked: the deposit matcher judges those again. */
  linkedOrFreeIns: () => ReadonlyMap<number, EligibleLegRow>;
  rejected: Set<string>;
  /** Credits a bank prints as the unemployment fund's: only a withdrawal from its account can be their other leg. */
  fundCredits: Set<number>;
  checkingIds: Set<number>;
  kindSlugFor: (accountId: number) => string | null;
  /** What the legs' bank lines and mails say of each other. */
  counterparts: () => CounterpartReader;
  /** How the deposit account's rows and the checking lines among the legs fit (`termDepositLines.ts`). */
  termDeposits: () => TermDepositFitReader<EligibleLegRow>;
};

export function loadPairingContext(): PairingContext {
  const legs = loadEligibleLegs();
  const checkingIds = new Set(listMovementBalanceCashAccountIds());
  const kindSlugByAccount = new Map<number, string | null>();
  const kindSlugFor = (accountId: number): string | null => {
    if (!kindSlugByAccount.has(accountId)) {
      kindSlugByAccount.set(accountId, accountKindSlugForAccountId(accountId));
    }
    return kindSlugByAccount.get(accountId) ?? null;
  };
  const outs: EligibleLegRow[] = [];
  const ins: EligibleLegRow[] = [];
  for (const leg of legs) {
    const kind = kindSlugFor(leg.account_id);
    if (leg.amount < 0) {
      if (mirrorLegDirectionAllowed(kind, leg.note, "out")) outs.push(leg);
    } else if (mirrorLegDirectionAllowed(kind, leg.note, "in")) {
      ins.push(leg);
    }
  }
  const spent = loadSpendingCategorizedOutflowIds(outs, checkingIds);
  const handLinked = new Set(handLinksOfDebits().map((l) => l.debit_movement_id));
  const free = outs.filter((o) => !spent.has(o.id) && !handLinked.has(o.id));
  let counterparts: CounterpartReader | null = null;
  let termDeposits: TermDepositFitReader<EligibleLegRow> | null = null;
  let linkedOrFreeIns: ReadonlyMap<number, EligibleLegRow> | null = null;
  return {
    outs: free,
    handLinkedOuts: outs.filter((o) => !spent.has(o.id) && handLinked.has(o.id)),
    ins,
    linkedOrFreeIns: () =>
      (linkedOrFreeIns ??= new Map(
        loadEligibleLegs(true).flatMap((l) => (l.amount > 0 && mirrorLegDirectionAllowed(kindSlugFor(l.account_id), l.note, "in") ? [[l.id, l] as const] : []))
      )),
    rejected: loadRejectedPairKeys(),
    fundCredits: unemploymentFundBankRowIds(),
    checkingIds,
    kindSlugFor,
    counterparts: () => (counterparts ??= counterpartReader(kindSlugFor)),
    termDeposits: () => (termDeposits ??= termDepositFitReader([...free, ...ins], kindSlugFor, checkingIds)),
  };
}

/** The day rule of a real-day pair: the inflow on or after the outflow, at most {@link MIRROR_PAIR_MAX_DAY_GAP} days later. */
export function mirrorPairDaysAllowed(outDay: string, inDay: string): boolean {
  return inDay >= outDay && Math.abs(daysBetweenIso(outDay, inDay)) <= MIRROR_PAIR_MAX_DAY_GAP;
}

/** A leg the mirror rule may make one side of a transfer, for a matcher that holds the other side as a document. */
export type MirrorPairLeg = {
  id: number;
  occurred_on: string;
  /** The day its documents state, whichever was read first (`bankLineDay.ts`). */
  line_day: string;
  amount: number;
  currency: string;
};

function mirrorPairLegs(legs: readonly EligibleLegRow[], accountId: number): MirrorPairLeg[] {
  const posted = new Map(db.prepare(`SELECT movement_id, posted_on FROM movement_bank_postings WHERE account_id = ?`).raw().all(accountId) as [number, string][]);
  const lineDay = bankLineDays(accountId);
  return legs
    .filter((l) => l.account_id === accountId)
    .map((l) => ({ id: l.id, occurred_on: l.occurred_on, line_day: lineDay(l.id, posted.get(l.id) ?? l.occurred_on), amount: l.amount, currency: l.currency }));
}

/**
 * The single-leg outflows of `accountId` that may be one leg of a transfer between own accounts,
 * by the rule the pairs use (`loadPairingContext`: eligible legs, direction allowed, not filed as
 * spending). For a matcher whose other side is no ledger row but a document that states the
 * arrival (a broker's deposit mail, `brokerDepositCheckingLines.ts`).
 */
export function mirrorEligibleOutflowsOf(accountId: number): MirrorPairLeg[] {
  return mirrorPairLegs(loadPairingContext().outs, accountId);
}

/** {@link mirrorEligibleOutflowsOf} for the inflows of `accountId`: a document states where the pesos left from (a retiro mail). */
export function mirrorEligibleInflowsOf(accountId: number): MirrorPairLeg[] {
  return mirrorPairLegs(loadPairingContext().ins, accountId);
}

/** A leg as its bank line and its mail are read. */
export const counterpartLeg = (leg: EligibleLegRow, side: "out" | "in") => ({
  movement_id: leg.transfer?.movement_id ?? leg.id,
  account_id: leg.account_id,
  side,
  printed: leg.transfer != null ? leg.transfer.printed : bankPrintedText(leg.id),
});

/**
 * The pairing rule for one (outflow, inflow): amount, accounts, the unemployment fund's credits, units, window,
 * term deposits (whose rows and lines pair only with each other), rejection, whom the lines name.
 */
export function pairingWindow(
  ctx: PairingContext,
  out: EligibleLegRow,
  inn: EligibleLegRow
): { gap: number; monthPrecision: boolean } | null {
  if (inn.account_id === out.account_id) return null;
  if (inn.currency !== out.currency) return null;
  if (inn.amount !== Math.abs(out.amount)) return null;
  if (ctx.fundCredits.has(inn.id) && ctx.kindSlugFor(out.account_id) !== UNEMPLOYMENT_FUND_KIND) return null;
  // One transfer row carries one units_delta — a pair where both legs move cuotas
  // (fund → fund) cannot be represented; leave those as two rows.
  if (legHasUnits(out) && legHasUnits(inn)) return null;
  // The deposit's own day rule is in the fit.
  const deposits = ctx.termDeposits();
  const withDeposit = [out, inn].some((l) => ctx.kindSlugFor(l.account_id) === TERM_DEPOSIT_KIND);
  if (withDeposit ? deposits.fit(out, inn) == null : deposits.isDepositLine(out) || deposits.isDepositLine(inn)) return null;
  const outMonthPrecision = mirrorLegIsMonthPrecision(ctx.kindSlugFor(out.account_id));
  const inMonthPrecision = mirrorLegIsMonthPrecision(ctx.kindSlugFor(inn.account_id));
  const monthPrecision = outMonthPrecision || inMonthPrecision;
  if (monthPrecision) {
    if (!monthPrecisionPairAllowed(out, inn, outMonthPrecision, inMonthPrecision)) return null;
  } else if (!withDeposit && !mirrorPairDaysAllowed(out.occurred_on, inn.occurred_on)) {
    return null;
  }
  if (ctx.rejected.has(`${out.id}|${inn.id}`)) return null;
  if (ctx.counterparts().verdict(counterpartLeg(out, "out"), counterpartLeg(inn, "in")) === "someone_else") return null;
  return { gap: Math.abs(daysBetweenIso(out.occurred_on, inn.occurred_on)), monthPrecision };
}

/** Days no gap inside one month reaches. */
const OUTSIDE_STAMPED_MONTH = 31;

/**
 * How near two legs are, for ranking. A month-precision leg is stamped with a month's end that is not its day, so a
 * leg anywhere inside that month goes before one across its boundary, which is nearer to the stamp and to nothing else.
 */
export function closeness(out: { occurred_on: string }, inn: { occurred_on: string }, monthPrecision: boolean): number {
  const gap = Math.abs(daysBetweenIso(out.occurred_on, inn.occurred_on));
  return monthPrecision && monthKey(out.occurred_on) !== monthKey(inn.occurred_on) ? gap + OUTSIDE_STAMPED_MONTH : gap;
}

/**
 * The lines that may be what a term deposit's renewal added or took out, each with the row that holds its pesos. A row
 * a line of its own whole pesos fits is no such row: the money moved whole.
 */
export function differencePairs(ctx: PairingContext, whole: ReadonlySet<EligibleLegRow>): { out: EligibleLegRow; in: EligibleLegRow; fit: TermDepositFit; other: EligibleLegRow | null }[] {
  const isDeposit = (l: EligibleLegRow) => ctx.kindSlugFor(l.account_id) === TERM_DEPOSIT_KIND;
  const pairs = (outs: EligibleLegRow[], ins: EligibleLegRow[]) =>
    outs.flatMap((out) =>
      ins.flatMap((inn) => {
        if (out.currency !== inn.currency || [out, inn].some((l) => whole.has(l)) || ctx.rejected.has(`${out.id}|${inn.id}`)) return [];
        const found = ctx.termDeposits().difference(out, inn);
        return found == null || (found.other != null && whole.has(found.other)) ? [] : [{ out, in: inn, ...found }];
      })
    );
  const onChecking = (l: EligibleLegRow) => ctx.checkingIds.has(l.account_id);
  return [...pairs(ctx.outs.filter(onChecking), ctx.ins.filter(isDeposit)), ...pairs(ctx.outs.filter(isDeposit), ctx.ins.filter(onChecking))];
}

/** Window flags of a pair: the cartola re-import window, and whether it crosses a month. */
function pairFlags(out: EligibleLegRow, inn: EligibleLegRow): { withinWindow: boolean; monthStraddle: boolean } {
  return {
    withinWindow: bankDateMatchesTransferDate(inn.occurred_on, out.occurred_on),
    monthStraddle: monthKey(inn.occurred_on) !== monthKey(out.occurred_on),
  };
}

function alternative(
  ctx: PairingContext,
  out: EligibleLegRow,
  inn: EligibleLegRow,
  side: "out" | "in"
): MirrorPairAlternative {
  const flags = pairFlags(out, inn);
  const leg = side === "out" ? out : inn;
  return {
    leg: toLegDto(leg, ctx.kindSlugFor(leg.account_id)),
    gap_days: Math.abs(daysBetweenIso(out.occurred_on, inn.occurred_on)),
    within_business_day_window: flags.withinWindow,
    month_straddle: flags.monthStraddle,
  };
}

/** Why two legs cannot be converted as they stand (`mirrorLegFlowsConflict`), else null. */
function pairBlockedReason(...ids: number[]): MirrorPairBlockedReason | null {
  return mirrorLegFlowsConflict(ids.map((id) => movementFlowId(id)))?.code ?? null;
}

/**
 * All current mirror-pair candidates, greedily consumed 1:1 ({@link closeness}, amount desc, ids asc).
 * Rejected combinations are skipped during enumeration, so a rejected pair's legs stay free to
 * match other partners. Candidate counts and alternatives are computed on the full non-rejected
 * match sets before greedy consumption. Link-established pairs come first and consume their legs, then
 * the ones the bank prints as one traspaso, before the heuristic runs.
 */
export function listMirrorPairCandidates(): MirrorPairCandidate[] {
  const ctx = loadPairingContext();

  /** `renewedRow`: the leg whose row holds the line's pesos and others, of a renewal's difference. */
  type RawPair = { out: EligibleLegRow; in: EligibleLegRow; gap: number; monthPrecision: boolean; renewedRow?: "out" | "in" };
  const pairs: RawPair[] = [];
  const add = (p: RawPair) => {
    pairs.push(p);
    insByOut.set(p.out.id, [...(insByOut.get(p.out.id) ?? []), p.in]);
    outsByIn.set(p.in.id, [...(outsByIn.get(p.in.id) ?? []), p.out]);
  };
  const insByOut = new Map<number, EligibleLegRow[]>();
  const outsByIn = new Map<number, EligibleLegRow[]>();
  for (const out of ctx.outs) {
    for (const inn of ctx.ins) {
      const w = pairingWindow(ctx, out, inn);
      if (w) add({ out, in: inn, gap: w.gap, monthPrecision: w.monthPrecision });
    }
  }
  const provenWhole = new Set(pairs.filter((p) => ctx.termDeposits().fit(p.out, p.in) === "proven").flatMap((p) => [p.out, p.in]));
  for (const d of differencePairs(ctx, provenWhole)) {
    const renewedRow = ctx.checkingIds.has(d.out.account_id) ? "in" : "out";
    add({ out: d.out, in: d.in, gap: Math.abs(daysBetweenIso(d.out.occurred_on, d.in.occurred_on)), monthPrecision: false, renewedRow });
  }

  pairs.sort(
    (a, b) =>
      Number(a.renewedRow != null) - Number(b.renewedRow != null) ||
      closeness(a.out, a.in, a.monthPrecision) - closeness(b.out, b.in, b.monthPrecision) ||
      Math.abs(b.out.amount) - Math.abs(a.out.amount) ||
      a.out.id - b.out.id ||
      a.in.id - b.in.id
  );

  const usedOut = new Set<number>();
  const usedIn = new Set<number>();
  const result: MirrorPairCandidate[] = [];

  // Link-established pairs first: the deposit link is the pairing evidence.
  for (const lp of collectLinkedLegPairs()) {
    if (ctx.rejected.has(`${lp.out.id}|${lp.in.id}`)) continue;
    const outKind = ctx.kindSlugFor(lp.out.account_id);
    const inKind = ctx.kindSlugFor(lp.in.account_id);
    if (!mirrorLegDirectionAllowed(outKind, lp.out.note, "out")) continue;
    if (!mirrorLegDirectionAllowed(inKind, lp.in.note, "in")) continue;
    const byHand = lp.link_source === "manual";
    if (!byHand && ctx.counterparts().verdict(counterpartLeg(lp.out, "out"), counterpartLeg(lp.in, "in")) === "someone_else") continue;
    // The matcher's guess by pesos gives way to the term deposit the line opened.
    if (!byHand && inKind !== TERM_DEPOSIT_KIND && ctx.termDeposits().isDepositLine(lp.out)) continue;
    usedOut.add(lp.out.id);
    usedIn.add(lp.in.id);
    const monthStraddle = monthKey(lp.in.occurred_on) !== monthKey(lp.out.occurred_on);
    result.push({
      out: toLegDto(lp.out, outKind),
      in: toLegDto(lp.in, inKind),
      gap_days: Math.abs(daysBetweenIso(lp.out.occurred_on, lp.in.occurred_on)),
      within_business_day_window: bankDateMatchesTransferDate(lp.in.occurred_on, lp.out.occurred_on),
      month_precision: mirrorLegIsMonthPrecision(outKind) || mirrorLegIsMonthPrecision(inKind),
      // A straddling pair the matcher linked stays per-pair review: the transfer takes the checking
      // (out) date, shifting the deposit's month attribution (e.g. cuotas count one month earlier).
      month_straddle: monthStraddle,
      out_candidate_count: 1,
      in_candidate_count: 1,
      // Neither has a competitor: a person made the link, or the matcher, which weighs every pair this list would offer
      // (`depositDebitPairs.ts`).
      out_alternatives: [],
      in_alternatives: [],
      confidence: !byHand && monthStraddle ? "ambiguous" : "high",
      linked: true,
      linked_by_hand: byHand,
      own_traspaso: false,
      bank_prints_apart: false,
      renewed_amount: null,
      blocked_reason: pairBlockedReason(lp.out.id, lp.in.id),
      hand_linked_deposits: [],
    });
  }

  const bank = ownTraspasoEvidence(ctx.outs, ctx.ins, ctx.kindSlugFor, (l, side) => ctx.counterparts().statedBy(counterpartLeg(l, side)));
  const printed = bank.pairs.filter((p) => pairingWindow(ctx, p.out, p.in) != null);
  const printedPairs = new Set(printed.map((p) => `${p.out.id}|${p.in.id}`));
  const ranked: RawPair[] = [...printed.map((p) => ({ ...p, gap: 0, monthPrecision: false })), ...pairs];

  for (const p of ranked) {
    if (usedOut.has(p.out.id) || usedIn.has(p.in.id)) continue;
    usedOut.add(p.out.id);
    usedIn.add(p.in.id);

    const flags = pairFlags(p.out, p.in);
    const ownTraspaso = printedPairs.has(`${p.out.id}|${p.in.id}`);
    const printsApart = bank.contradicts(p.out, p.in);
    const inAlternatives = (ownTraspaso ? [] : (insByOut.get(p.out.id) ?? []))
      .filter((i) => i.id !== p.in.id)
      .sort((a, b) => closeness(p.out, a, p.monthPrecision) - closeness(p.out, b, p.monthPrecision))
      .map((i) => alternative(ctx, p.out, i, "in"));
    const outAlternatives = (ownTraspaso ? [] : (outsByIn.get(p.in.id) ?? []))
      .filter((o) => o.id !== p.out.id)
      .map((o) => alternative(ctx, o, p.in, "out"));
    // Month-precision pairs skip the bank-window requirement: the converted transfer carries the
    // real-day (cartola) leg's date, so cartola re-import dedupe matches same-day regardless.
    const high =
      inAlternatives.length === 0 &&
      outAlternatives.length === 0 &&
      !printsApart &&
      !flags.monthStraddle &&
      p.renewedRow == null &&
      (p.monthPrecision || flags.withinWindow);
    const line = p.renewedRow === "in" ? p.out : p.in;
    const renewed = p.renewedRow == null ? null : p[p.renewedRow];
    /** Of a renewal's difference, the row's leg is only the line's pesos. */
    const legDto = (l: EligibleLegRow) => toLegDto(l === renewed ? { ...l, amount: -line.amount } : l, ctx.kindSlugFor(l.account_id));

    result.push({
      out: legDto(p.out),
      in: legDto(p.in),
      gap_days: p.gap,
      within_business_day_window: flags.withinWindow,
      month_precision: p.monthPrecision,
      month_straddle: flags.monthStraddle,
      out_candidate_count: 1 + inAlternatives.length,
      in_candidate_count: 1 + outAlternatives.length,
      out_alternatives: outAlternatives,
      in_alternatives: inAlternatives,
      confidence: high ? "high" : "ambiguous",
      linked: false,
      linked_by_hand: false,
      own_traspaso: ownTraspaso,
      bank_prints_apart: printsApart,
      renewed_amount: renewed == null ? null : Math.abs(renewed.amount),
      blocked_reason: renewed == null ? pairBlockedReason(p.out.id, p.in.id) : pairBlockedReason(line.id),
      hand_linked_deposits: [],
    });
  }
  return [...result, ...pairsOfHandLinkedDebits(ctx, usedOut, usedIn)];
}

/**
 * The inflows left with no pair that a debit linked by hand to another deposit fits, whole or as what a renewal added:
 * which of the two it paid is a person's to say.
 */
function pairsOfHandLinkedDebits(ctx: PairingContext, usedOut: ReadonlySet<number>, usedIn: ReadonlySet<number>): MirrorPairCandidate[] {
  const depositsOf = new Map<number, number[]>();
  for (const l of handDepositLinks()) depositsOf.set(l.debit_movement_id, [...(depositsOf.get(l.debit_movement_id) ?? []), l.deposit_movement_id]);
  const taken = new Set(usedIn);
  const paired = new Set([...ctx.outs.filter((o) => usedOut.has(o.id)), ...ctx.ins.filter((i) => usedIn.has(i.id))]);
  return ctx.handLinkedOuts.flatMap((out): MirrorPairCandidate[] => {
    const deposits = depositsOf.get(out.id);
    if (deposits == null || usedOut.has(out.id)) return [];
    const [nearest] = ctx.ins
      .filter((i) => !taken.has(i.id))
      .flatMap((i) => {
        const w = pairingWindow(ctx, out, i);
        return w == null ? [] : [{ i, w, days: closeness(out, i, w.monthPrecision) }];
      })
      .sort((a, b) => a.days - b.days || a.i.id - b.i.id);
    const added = nearest != null ? [] : differencePairs({ ...ctx, outs: [out] }, paired).filter((d) => d.out === out && !taken.has(d.in.id));
    const inn = nearest?.i ?? (added.length === 1 ? added[0]!.in : null);
    if (inn == null) return [];
    taken.add(inn.id);
    const flags = pairFlags(out, inn);
    return [
      {
        out: toLegDto(out, ctx.kindSlugFor(out.account_id)),
        in: toLegDto({ ...inn, amount: -out.amount }, ctx.kindSlugFor(inn.account_id)),
        gap_days: Math.abs(daysBetweenIso(out.occurred_on, inn.occurred_on)),
        within_business_day_window: flags.withinWindow,
        month_precision: nearest?.w.monthPrecision ?? false,
        month_straddle: flags.monthStraddle,
        out_candidate_count: 1,
        in_candidate_count: 1,
        out_alternatives: [],
        in_alternatives: [],
        confidence: "ambiguous",
        linked: false,
        linked_by_hand: false,
        own_traspaso: false,
        bank_prints_apart: false,
        renewed_amount: nearest != null ? null : inn.amount,
        blocked_reason: pairBlockedReason(...(nearest != null ? [out.id, inn.id] : [out.id])),
        hand_linked_deposits: deposits.map((id) => singleLegDto(id, ctx.kindSlugFor)),
      },
    ];
  });
}

function singleLegDto(movementId: number, kindSlugFor: (accountId: number) => string | null): MirrorLegDto {
  const row = db
    .prepare(
      `SELECT m.id, m.account_id, a.name AS account_name, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, m.units_delta, m.note
       FROM movements m JOIN accounts a ON a.id = m.account_id WHERE m.id = ?`
    )
    .get(movementId) as EligibleLegRow | undefined;
  if (row == null) throw new Error(`movement ${movementId} is no single-leg row`);
  return toLegDto(row, kindSlugFor(row.account_id));
}

export type ResolvedMirrorPair = {
  out_movement_id: number;
  in_movement_id: number;
};

/**
 * The convertible pair a request names: a current candidate, or one of an ambiguous candidate's
 * alternatives in place of its greedy pick on that side. Null when the pair is not offered.
 */
export function resolveMirrorPairRef(
  candidates: readonly MirrorPairCandidate[],
  ref: { out_movement_id: number; in_movement_id: number }
): ResolvedMirrorPair | null {
  for (const c of candidates) {
    if (c.out.movement_id === ref.out_movement_id && c.in.movement_id === ref.in_movement_id) {
      return { ...ref };
    }
  }
  for (const c of candidates) {
    if (c.confidence !== "ambiguous") continue;
    const alt =
      c.in.movement_id === ref.in_movement_id
        ? c.out_alternatives.find((a) => a.leg.movement_id === ref.out_movement_id)
        : c.out.movement_id === ref.out_movement_id
          ? c.in_alternatives.find((a) => a.leg.movement_id === ref.in_movement_id)
          : undefined;
    if (alt) return { ...ref };
  }
  return null;
}

/** A single-leg row's amount signed by its direction: a foreign `withdrawal` states it positive. */
function signedLegAmount(amount: number, flowKind: string | null): number {
  return flowKind === "withdrawal" ? -Math.abs(amount) : amount;
}

/** Rejected pairs whose both legs still exist (FK cascade removes the rest), for the panel's restore list. */
export function listRejectedMirrorPairs(): RejectedMirrorPair[] {
  const rows = db
    .prepare(
      `SELECT r.out_movement_id, r.in_movement_id, r.created_at,
              mo.account_id AS out_account_id, ao.name AS out_account_name,
              mo.occurred_on AS out_occurred_on, ${minorAmountSql("mo.amount_minor", "mo.currency")} AS out_amount, mo.currency AS out_currency,
              mo.flow_kind AS out_flow_kind, mo.units_delta AS out_units_delta,
              mi.account_id AS in_account_id, ai.name AS in_account_name,
              mi.occurred_on AS in_occurred_on, ${minorAmountSql("mi.amount_minor", "mi.currency")} AS in_amount, mi.currency AS in_currency,
              mi.flow_kind AS in_flow_kind, mi.units_delta AS in_units_delta
       FROM movement_mirror_pair_rejections r
       JOIN movements mo ON mo.id = r.out_movement_id
       JOIN accounts ao ON ao.id = mo.account_id
       JOIN movements mi ON mi.id = r.in_movement_id
       JOIN accounts ai ON ai.id = mi.account_id
       ORDER BY mo.occurred_on DESC`
    )
    .all() as {
    out_movement_id: number;
    in_movement_id: number;
    created_at: string;
    out_account_id: number;
    out_account_name: string;
    out_occurred_on: string;
    out_amount: number;
    out_currency: string;
    out_flow_kind: string | null;
    out_units_delta: number | null;
    in_account_id: number;
    in_account_name: string;
    in_occurred_on: string;
    in_amount: number;
    in_currency: string;
    in_flow_kind: string | null;
    in_units_delta: number | null;
  }[];
  rows.sort((a, b) => b.out_occurred_on.localeCompare(a.out_occurred_on) || compareSameDay(a.out_movement_id, b.out_movement_id) || compareSameDay(a.in_movement_id, b.in_movement_id));
  return rows.map((r) => ({
    out: {
      movement_id: r.out_movement_id,
      account_id: r.out_account_id,
      account_name: r.out_account_name,
      kind_slug: accountKindSlugForAccountId(r.out_account_id),
      occurred_on: r.out_occurred_on,
      amount: signedLegAmount(r.out_amount, r.out_flow_kind),
      currency: r.out_currency,
      units_delta: r.out_units_delta,
      name: mirrorLegName({ id: r.out_movement_id, account_id: r.out_account_id }),
    },
    in: {
      movement_id: r.in_movement_id,
      account_id: r.in_account_id,
      account_name: r.in_account_name,
      kind_slug: accountKindSlugForAccountId(r.in_account_id),
      occurred_on: r.in_occurred_on,
      amount: signedLegAmount(r.in_amount, r.in_flow_kind),
      currency: r.in_currency,
      units_delta: r.in_units_delta,
      name: mirrorLegName({ id: r.in_movement_id, account_id: r.in_account_id }),
    },
    created_at: r.created_at,
  }));
}
