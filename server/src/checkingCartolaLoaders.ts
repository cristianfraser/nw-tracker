/**
 * DB row loaders + candidate-pool types for the checking gastos / deposit-matching engine
 * (`flowsCheckingGastos.ts`). This layer only SELECTs and shapes rows — classification
 * lives in `checkingDescriptionPredicates.ts`, pairing policy in the engine.
 */
import { minorAmountSql } from "./moneySql.js";
import { foreignCashCurrencyOf } from "./cashCurrency.js";
import { convertCurrency } from "./rates.js";
import { HOME_CURRENCY, currencySmallestCoin } from "./displayUnits.js";
import { handLinksOfDebits } from "./flows/debitClaims.js";
import { CHECKING_LISTED_SOURCE_KINDS, movementSourceKindInSql } from "./flows/flowEvidence.js";
import { LISTED_FACTS_COLUMNS_SQL, listedFactsOfEvidence, type ListedFactsEvidence } from "./movementListingFacts.js";
import { TERM_DEPOSIT_KIND } from "./accountProfile.js";
import { accountBucketKindSlug, accountKindSlugForAccountId } from "./accountBucket.js";
import {
  loadMergedDepositInflowEventsBankDatedWithTransferCounter,
  type DepositInflowEventWithCounter,
} from "./accountDeposits.js";
import { dashboardBucketForAssetGroupSlug } from "./assetGroupTree.js";

import { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda } from "./budaAccounts.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { cartolaRowsOf } from "./checkingCartolaPartialReconcile.js";
import { CHECKING_GASTOS_CASH_GROUP, isCheckingOwnTraspasoInflow } from "./checkingDescriptionPredicates.js";
import { bankRowText, movementDescription, type BankRowText } from "./bankRowFacts.js";
import { db } from "./db.js";
import { DEPOSIT_FLOW_KIND_STATE } from "./depositFlowKind.js";
import { MOVEMENT_CLP_LEG_SQL } from "./movementAmounts.js";
import { signedNativeDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";
import {
  accountIdsUnderCheckingAccounts,
  cartolaCashAccountIdOptional,
  listMovementBalanceCashAccountIds,
} from "./movementBalanceCashAccounts.js";
import { listOutsideDeposits } from "./outsideDeposits.js";

/**
 * A checking account's movement as the bank listed it. Which document listed it — the monthly
 * cartola, or the daily «últimos movimientos» feed until that month's cartola replaces the row —
 * is decided by `listCheckingMovements` alone: consumers ask for the account's inflows or
 * outflows, never for a source.
 */
export type CheckingMovementRow = BankRowText & {
  id: number;
  occurred_on: string;
  amount_clp: number;
};

/** A bank-listed row as the matchers read it: its day, pesos and text (`bankRowFacts.ts`, never its note). */
export type CheckingCredit = BankRowText & {
  occurred_on: string;
  amount_clp: number;
};

export type CheckingWithdrawal = CheckingCredit;

export type CheckingWithdrawalWithAccount = CheckingMovementRow & { account_id: number };

export type DepositMatchCandidate = {
  occurred_on: string;
  amount_clp: number;
  account_id: number;
  category_slug: string;
  group_slug: string;
  /**
   * The deposit's own identity — one outflow claims it, never two, and two twin deposits (same
   * account, day and pesos) are two claims. `<account>|<event key>` from the merged deposit timeline.
   */
  claim_key: string;
  /** The movement row the deposit is, when it is a movement on the account (not a transfer leg). */
  movement_id: number | null;
  /**
   * The flow the event is a leg of (the movement's, a transfer's for either leg); with the account
   * it is the claim an outflow pairing consumes (bug 8: never account|day|pesos, which made twin
   * outflows one claim).
   */
  flow_id?: number | null;
  /**
   * Set on a credit to a checking account only: the bank printed it as a traspaso from the client's
   * other checking account. Any other credit there (a third party's transfer, a salary) funded by
   * no debit of the client's, so no checking debit may claim it as its internal transfer.
   */
  checking_own_traspaso?: boolean;
  /**
   * Set on an outflow whose record already says where the money went ({@link outflowFacts}): no bank credit is searched
   * for it. The reconciliation page lists these too, with the status their record gives.
   */
  explained?: "transfer" | "link" | "cash";
};

/** {@link DepositMatchCandidate.checking_own_traspaso} for a credit on `accountId`. */
function checkingOwnTraspasoFlag(
  accountId: number,
  movementId: number | null,
  checkingIds: ReadonlySet<number>
): { checking_own_traspaso?: boolean } {
  if (!checkingIds.has(accountId)) return {};
  if (movementId == null) return { checking_own_traspaso: false };
  return { checking_own_traspaso: isCheckingOwnTraspasoInflow(movementDescription(movementId)) };
}

/** Claim identity + movement row of a merged deposit event (see {@link DepositMatchCandidate}). */
export function depositEventClaimIdentity(
  accountId: number,
  e: Pick<DepositInflowEventWithCounter, "event_key">
): { claim_key: string; movement_id: number | null; flow_id: number | null } {
  if (e.event_key == null) {
    throw new Error(`deposit event on account ${accountId} carries no event key`);
  }
  const m = /^m:(\d+)$/.exec(e.event_key);
  const leg = /^[mt]:(\d+)(?::|$)/.exec(e.event_key);
  const flow = leg
    ? (db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(Number(leg[1])) as { flow_id: number | null } | undefined)
    : undefined;
  return { claim_key: `${accountId}|${e.event_key}`, movement_id: m ? Number(m[1]) : null, flow_id: flow?.flow_id ?? null };
}

/**
 * One candidate per claim key. The cuenta vista's own credits are loaded twice (as a deposit-flow
 * account and as an internal-transfer target) with identical fields; any other repeat, or a repeat
 * that disagrees, is a loader bug.
 */
function uniqueDepositCandidatesByClaimKey(candidates: readonly DepositMatchCandidate[]): DepositMatchCandidate[] {
  const byKey = new Map<string, DepositMatchCandidate>();
  const out: DepositMatchCandidate[] = [];
  for (const c of candidates) {
    const prev = byKey.get(c.claim_key);
    if (prev == null) {
      byKey.set(c.claim_key, c);
      out.push(c);
      continue;
    }
    if (
      prev.occurred_on !== c.occurred_on ||
      prev.amount_clp !== c.amount_clp ||
      prev.category_slug !== c.category_slug ||
      prev.group_slug !== c.group_slug ||
      prev.checking_own_traspaso !== c.checking_own_traspaso
    ) {
      throw new Error(`deposit claim key ${c.claim_key} loaded twice with different fields`);
    }
  }
  return out;
}

/**
 * Every movement the bank listed on a checking account, inflows («in») or outflows («out»),
 * oldest first: the cartola's rows, the daily feed's rows its cartola has not replaced yet, and
 * the rows rebuilt from the bank's own mails for months whose cartola is lost
 * (`import:santander-mail|…`, `import:mach-mail|…`: evidence kind `mail_rebuilt`), and incoming
 * transfers' credits written from their mails before the feed lists them (`transfer_notice_movements`).
 * The cartola import restates the daily rows it lists as its own rows (`checkingCartolaPlanApply.ts`);
 * a daily row a cartola row on file already covers (its listing facts against the cartola's, the
 * tolerant `partialDescriptionsMatch`) is left out here, so a movement never counts twice.
 * The opening-balance anchor and hand-made rows are not bank movements.
 */
export function listCheckingMovements(accountId: number, direction: "in" | "out"): CheckingMovementRow[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.occurred_on, ${MOVEMENT_CLP_LEG_SQL} AS amount_clp, e.source_kind AS kind, ${LISTED_FACTS_COLUMNS_SQL}
       FROM movements m
       LEFT JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
       WHERE m.account_id = ?
         AND ${MOVEMENT_CLP_LEG_SQL} ${direction === "in" ? ">" : "<"} 0
         AND ${movementSourceKindInSql("m", CHECKING_LISTED_SOURCE_KINDS)}
       ORDER BY m.occurred_on, m.id`
    )
    .all(accountId) as ({ id: number; occurred_on: string; amount_clp: number } & ListedFactsEvidence & { kind: string | null })[];
  return rows
    .filter((row) => {
      if (row.kind !== "daily_listing") return true;
      const listed = listedFactsOfEvidence(row.id, row.kind, row)!;
      return cartolaRowsOf(accountId, {
        occurred_on: listed.bank_day,
        amount_clp: listed.amount_clp,
        description: listed.description,
        document_no: listed.document_no,
      }).length === 0;
    })
    .map(({ id, occurred_on, amount_clp }) => ({ id, occurred_on, amount_clp, ...bankRowText(id) }));
}

/**
 * The foreign checking accounts: cash ledgers held in a currency other than pesos (a declared
 * `cash_currency`, or a legacy `usd` leaf) filed under Checking accounts — the Chilean bank's
 * dollar cuenta corriente, a US bank account, a euro account. Their bank-listed rows are read by
 * {@link listForeignCheckingMovements}; such an account whose rows no bank document lists (the
 * Chilean dollar one: every row there is a transfer or written from another document) reads empty.
 */
export function listForeignCheckingAccountIds(): number[] {
  return accountIdsUnderCheckingAccounts().filter((id) => foreignCashCurrencyOf(id) != null);
}

/**
 * Every account in the checking role, in any currency: the checking members (the cartola kinds and the peso
 * wallets filed under Checking accounts) and the foreign checking accounts. Never tell them by kind: a wallet's
 * (`clp`) is a broker's peso cash too, and a dollar one's (`usd`) a broker's dollars.
 */
export function listCheckingRoleAccountIds(): ReadonlySet<number> {
  return new Set([...listMovementBalanceCashAccountIds(), ...listForeignCheckingAccountIds()]);
}

/** A foreign checking account's bank-listed movement: its own amount, its pesos and dollars at the day's rate. */
export type ForeignCheckingMovementRow = CheckingMovementRow & {
  /** The account's currency (`accounts.cash_currency`). */
  currency: string;
  /** In the account's currency, positive (the direction is the list asked for). */
  amount_native: number;
  /** Dollars, positive: a dollar account's own, else the amount at the day's mid. */
  amount_usd: number;
};

/** `amount` (in `currency`) at the stored mid of `day` in `to`, through rates.ts; no rate on file throws. */
export function foreignCheckingAmountIn(amount: number, currency: string, to: string, day: string, what: string): number {
  if (currency === to) return amount;
  const v = convertCurrency(amount, currency, to, day, { side: "mid", storedOnly: true });
  if (v == null || !Number.isFinite(v)) throw new Error(`${what}: no ${currency}→${to} rate on or before ${day}`);
  return v;
}

/**
 * {@link listCheckingMovements} for a foreign checking account: the single-leg rows its bank
 * documents list (the same evidence kinds), inflows or outflows by their direction in the
 * account's currency, oldest first. `amount_clp` is the amount at the day's stored mid on or
 * before the movement's day (signed like the peso lists: credits positive, debits negative) — how
 * the peso views price them. A listed row that moves none of the account's currency, or a day with
 * no rate, throws.
 */
export function listForeignCheckingMovements(accountId: number, direction: "in" | "out"): ForeignCheckingMovementRow[] {
  const currency = foreignCashCurrencyOf(accountId);
  if (currency == null) throw new Error(`account ${accountId} is not a foreign cash account`);
  const coin = currencySmallestCoin(currency);
  const rows = db
    .prepare(
      `SELECT id, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency,
              occurred_on, units_delta, flow_kind
       FROM movements
       WHERE account_id = ?
         AND ${movementSourceKindInSql("movements", CHECKING_LISTED_SOURCE_KINDS)}
       ORDER BY occurred_on, id`
    )
    .all(accountId) as (MovementTransferRow & { id: number; occurred_on: string })[];
  const out: ForeignCheckingMovementRow[] = [];
  for (const r of rows) {
    const native = signedNativeDeltaForAccountMovement(r, accountId, currency);
    if (!(Math.abs(native) >= coin / 2)) {
      throw new Error(`${currency.toUpperCase()} checking movement ${r.id}: a listed row that moves no ${currency.toUpperCase()}`);
    }
    if (direction === "in" ? native < 0 : native > 0) continue;
    const what = `${currency.toUpperCase()} checking movement ${r.id}`;
    out.push({
      id: r.id,
      occurred_on: r.occurred_on,
      amount_clp: Math.round(foreignCheckingAmountIn(native, currency, HOME_CURRENCY, r.occurred_on, what)),
      currency,
      amount_native: Math.abs(native),
      amount_usd: Math.abs(foreignCheckingAmountIn(native, currency, "usd", r.occurred_on, what)),
      ...bankRowText(r.id),
    });
  }
  return out;
}

/** Whether a movement is a credit the bank listed on a checking account (see `listCheckingMovements`). */
export function isCheckingCredit(movementId: number): boolean {
  const row = db.prepare(`SELECT account_id FROM movements WHERE id = ?`).get(movementId) as
    | { account_id: number | null }
    | undefined;
  if (row?.account_id == null) return false;
  return listCheckingMovements(row.account_id, "in").some((m) => m.id === movementId);
}

export function loadCheckingCredits(accountId: number): CheckingCredit[] {
  return listCheckingMovements(accountId, "in").map(({ id: _id, ...row }) => row);
}

export function loadMovementBalanceCashCredits(accountIds = listMovementBalanceCashAccountIds()): CheckingCredit[] {
  const out: CheckingCredit[] = [];
  for (const accountId of accountIds) {
    out.push(...loadCheckingCredits(accountId));
  }
  out.sort((a, b) => {
    const d = a.occurred_on.localeCompare(b.occurred_on);
    if (d !== 0) return d;
    return a.amount_clp - b.amount_clp;
  });
  return out;
}

/** The checking lines that are one transfer with a term deposit's row now, as the bank listed them; `amount_clp` signed. */
function pairedTermDepositLines(side: "out" | "in"): CheckingCredit[] {
  const deposit = side === "in" ? "from_account_id" : "to_account_id";
  const paired = db
    .prepare(
      `SELECT m.${deposit} AS deposit_account_id, g.${side}_occurred_on AS occurred_on, ${minorAmountSql(`g.${side}_amount_minor`, `g.${side}_currency`)} AS amount_clp,
              g.${side}_listed_description AS description, g.${side}_listed_document_no AS document_no, g.${side}_listed_branch AS branch
       FROM movement_mirror_merges g JOIN movements m ON m.id = g.transfer_movement_id
       WHERE g.${side}_listed_description IS NOT NULL ORDER BY g.${side}_occurred_on, g.transfer_movement_id`
    )
    .all() as (CheckingCredit & { deposit_account_id: number })[];
  return paired.filter((r) => accountKindSlugForAccountId(r.deposit_account_id) === TERM_DEPOSIT_KIND).map(({ deposit_account_id: _deposit, ...line }) => line);
}

/**
 * The checking credits that may say a term deposit was paid out: every credit, and those that are one transfer with
 * the deposit's payout now.
 */
export function loadTermDepositReturnCredits(): CheckingCredit[] {
  return [...loadMovementBalanceCashCredits(), ...pairedTermDepositLines("in")];
}

/** The same for the charges that may have paid into one: none a person linked to another deposit. */
export function loadTermDepositCharges(): CheckingWithdrawal[] {
  const linked = new Set(handLinksOfDebits().map((l) => l.debit_movement_id));
  return [...loadAllCheckingWithdrawals().filter((w) => !linked.has(w.id)).map(({ id: _id, account_id: _account, ...line }) => line), ...pairedTermDepositLines("out")];
}

export function loadCheckingWithdrawals(accountId: number): CheckingWithdrawal[] {
  return listCheckingMovements(accountId, "out").map(({ id: _id, ...row }) => row);
}

export function loadAllCheckingWithdrawals(): CheckingWithdrawalWithAccount[] {
  const out: CheckingWithdrawalWithAccount[] = [];
  for (const accountId of listMovementBalanceCashAccountIds()) {
    for (const row of listCheckingMovements(accountId, "out")) {
      out.push({ ...row, account_id: accountId });
    }
  }
  return out;
}

/**
 * Account kinds whose flows never enter the matcher candidate pools. A DAP's opening and payout pair with
 * the checking line that names the deposit (`termDepositPairs.ts`), which is no expense or income meanwhile, so a
 * DAP abono must not be claimable by an unrelated same-amount checking wire, and a DAP retiro must
 * not be consumable as a capital return.
 */
const MATCHER_EXCLUDED_ACCOUNT_KIND_SLUGS: ReadonlySet<string> = new Set([TERM_DEPOSIT_KIND]);
// Coin accounts funded by the Buda buffer (`loadCryptoCoinAccountIdsFundedByBuda`) are left out of
// both pools as well: a coin buy is paid from the buffer and a coin sell pays into it, so neither
// crosses the checking boundary. The buffer's abono (money from checking) and retiro (money back)
// are the checking-side legs; a coin buy on the same day for the same pesos would otherwise claim
// the checking debit that funded the abono.

function listDepositFlowAccounts(): { account_id: number; category_slug: string; group_slug: string }[] {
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
    .map((r) => {
      const dash = dashboardBucketForAssetGroupSlug(r.bucket_slug);
      // Null outside the net-worth buckets (liabilities, unplaced groups).
      if (!dash) return null;
      return {
        account_id: r.account_id,
        category_slug: accountBucketKindSlug(r.bucket_slug),
        group_slug: dash,
      };
    })
    .filter((r): r is { account_id: number; category_slug: string; group_slug: string } => r != null);
}

/** The movement a deposit event is or is a leg of, from its claim key (`<account>|m:<id>`, `t:<id>…`, `u:<id>…`). */
export function depositEventMovementId(claimKey: string): number {
  const m = /\|[mtu]:(\d+)(?::|$)/.exec(claimKey);
  if (!m) throw new Error(`deposit event ${claimKey} names no movement`);
  return Number(m[1]);
}

/**
 * What the record says of money that left an account:
 *  - `inside`: it never left. The Buda wallet's pesos leave the exchange only as a `retiro` (the rest bought coins), and
 *    a row of one account with a kind other than a withdrawal's is a trade, a fee or a fund switch;
 *  - `explained`: its other side is on file, so nothing may be paired with it by amount and day. A transfer row names
 *    both accounts (a move to checking, a conversion, a fund switch, a converted mirror pair); a deposit link joins it
 *    to another movement, and a person may have said the money was taken in cash (`cashWithdrawals.ts`).
 */
function outflowFacts(movementId: number, onBudaWallet: boolean): { inside: boolean; explained?: "transfer" | "link" | "cash" } {
  const m = db
    .prepare(
      `SELECT m.account_id IS NULL AS transfer, m.flow_kind,
              (SELECT b.kind FROM buda_wallet_movement_kinds b WHERE b.movement_id = m.id) AS wallet_kind,
              EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'funded_deposit' AND m.flow_id IN (l.flow_id, l.counterpart_flow_id)) AS linked,
              EXISTS (SELECT 1 FROM flow_cash_withdrawals c WHERE c.flow_id = m.flow_id) AS cash
       FROM movements m WHERE m.id = ?`
    )
    .get(movementId) as { transfer: number; flow_kind: string | null; wallet_kind: string | null; linked: number; cash: number };
  if (onBudaWallet && m.wallet_kind !== "retiro") return { inside: true };
  if (m.transfer === 1) return { inside: false, explained: "transfer" };
  if (m.flow_kind != null && m.flow_kind !== "withdrawal") return { inside: true };
  if (m.cash === 1) return { inside: false, explained: "cash" };
  return m.linked === 1 ? { inside: false, explained: "link" } : { inside: false };
}

/** The outflows the deposits reconciliation lists as redemptions: every one but the AFP's. */
export function loadNetWorthCapitalReturnLedgerOutflows(): DepositMatchCandidate[] {
  return loadNetWorthCapitalOutflowCandidates().filter((o) => o.category_slug !== "afp");
}

/** Money that left an investment account, explained or not ({@link DepositMatchCandidate.explained}). */
export function loadNetWorthCapitalOutflowCandidates(): DepositMatchCandidate[] {
  const budaFunded = loadCryptoCoinAccountIdsFundedByBuda();
  const budaWallet = loadBudaBufferAccountId();
  // Checking is the funding source, never a capital return: money leaving it is spending or a transfer,
  // and a bank credit of the same pesos would otherwise be dropped from income as that «return».
  const checking = listCheckingRoleAccountIds();
  const accounts = listDepositFlowAccounts().filter(
    (a) =>
      !checking.has(a.account_id) &&
      !MATCHER_EXCLUDED_ACCOUNT_KIND_SLUGS.has(a.category_slug) &&
      !budaFunded.has(a.account_id)
  );
  const ids = accounts.map((a) => a.account_id);
  const metaById = new Map(
    accounts.map((a) => [a.account_id, { category_slug: a.category_slug, group_slug: a.group_slug }])
  );
  const byAccount = loadMergedDepositInflowEventsBankDatedWithTransferCounter(ids);
  const out: DepositMatchCandidate[] = [];
  for (const [accountId, events] of byAccount) {
    const meta = metaById.get(accountId);
    if (!meta) continue;
    for (const e of events) {
      if (e.amt >= 0 || !Number.isFinite(e.amt)) continue;
      const identity = depositEventClaimIdentity(accountId, e);
      const { inside, explained } = outflowFacts(depositEventMovementId(identity.claim_key), accountId === budaWallet);
      if (inside) continue;
      out.push({
        occurred_on: e.occurred_on,
        amount_clp: Math.round(Math.abs(e.amt)),
        account_id: accountId,
        category_slug: meta.category_slug,
        group_slug: meta.group_slug,
        ...identity,
        explained,
      });
    }
  }
  return out;
}

/**
 * A leg of a row between two accounts (a transfer, a conversion, a purchase) is explained by its row, whichever account
 * the money left: a debit of its pesos paid for something else, and matched to the leg (which has no movement of its own
 * to link) it would leave the deposit it did pay without its debit.
 */
function depositEventExplainedByTransfer(claimKey: string): boolean {
  return db.prepare(`SELECT 1 FROM movements WHERE id = ? AND account_id IS NULL`).get(depositEventMovementId(claimKey)) != null;
}

function loadCuentaVistaInternalTransferCredits(checkingIds: ReadonlySet<number>): DepositMatchCandidate[] {
  const vistaId = cartolaCashAccountIdOptional("cuenta_vista");
  if (vistaId == null) return [];
  const byAccount = loadMergedDepositInflowEventsBankDatedWithTransferCounter([vistaId]);
  const events = byAccount.get(vistaId) ?? [];
  return events
    .filter((e) => e.amt > 0 && Number.isFinite(e.amt))
    .flatMap((e) => {
      const identity = depositEventClaimIdentity(vistaId, e);
      if (depositEventExplainedByTransfer(identity.claim_key)) return [];
      return [{
        occurred_on: e.occurred_on,
        amount_clp: Math.round(e.amt),
        account_id: vistaId,
        category_slug: "cuenta_vista",
        group_slug: CHECKING_GASTOS_CASH_GROUP,
        ...identity,
        ...checkingOwnTraspasoFlag(vistaId, identity.movement_id, checkingIds),
      }];
    });
}

export function checkingGastosAccountCategorySlug(accountId: number): string {
  const row = db
    .prepare(
      `SELECT g.slug AS bucket_slug FROM accounts a
       JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE a.id = ?`
    )
    .get(accountId) as { bucket_slug: string } | undefined;
  return row ? accountBucketKindSlug(row.bucket_slug) : "";
}

/** Frozen: the checking matcher indexes the list by amount once (`depositsOfAmount`). */
export function loadDepositMatchCandidates(): readonly DepositMatchCandidate[] {
  return dbStateMemo("checkingCartolaLoaders:depositMatchCandidates", "", buildDepositMatchCandidates);
}

function buildDepositMatchCandidates(): readonly DepositMatchCandidate[] {
  const budaFunded = loadCryptoCoinAccountIdsFundedByBuda();
  // A dollar checking account's credits (a US salary) are never deposits a checking debit funded.
  const dollarChecking = new Set(listForeignCheckingAccountIds());
  const accounts = listDepositFlowAccounts().filter(
    (a) => !MATCHER_EXCLUDED_ACCOUNT_KIND_SLUGS.has(a.category_slug) && !budaFunded.has(a.account_id) && !dollarChecking.has(a.account_id)
  );
  const ids = accounts.map((a) => a.account_id);
  const metaById = new Map(
    accounts.map((a) => [a.account_id, { category_slug: a.category_slug, group_slug: a.group_slug }])
  );
  const checkingIds = new Set(listMovementBalanceCashAccountIds());
  const byAccount = loadMergedDepositInflowEventsBankDatedWithTransferCounter(ids);
  // A deposit a person said someone else paid in was funded by no own debit.
  const paidByOthers = new Set(listOutsideDeposits().map((d) => d.movement_id));
  // Nor was the State's bonus of an APV.
  const stateBonuses = new Set(db.prepare(`SELECT id FROM movements WHERE flow_kind = '${DEPOSIT_FLOW_KIND_STATE}'`).pluck().all() as number[]);
  // A sale of coins stays in Buda's pesos: only an `abono` came from outside.
  const budaId = loadBudaBufferAccountId();
  const abonos = new Set(db.prepare(`SELECT movement_id FROM buda_wallet_movement_kinds WHERE kind = 'abono'`).pluck().all() as number[]);
  const out: DepositMatchCandidate[] = [];
  for (const [accountId, events] of byAccount) {
    const meta = metaById.get(accountId);
    const category_slug = meta?.category_slug ?? "";
    const group_slug = meta?.group_slug ?? "";
    for (const e of events) {
      if (e.amt <= 0 || !Number.isFinite(e.amt)) continue;
      const identity = depositEventClaimIdentity(accountId, e);
      if (depositEventExplainedByTransfer(identity.claim_key)) continue;
      if (identity.movement_id != null && (paidByOthers.has(identity.movement_id) || stateBonuses.has(identity.movement_id))) continue;
      if (accountId === budaId && identity.movement_id != null && !abonos.has(identity.movement_id)) continue;
      out.push({
        occurred_on: e.occurred_on,
        amount_clp: Math.round(e.amt),
        account_id: accountId,
        category_slug,
        group_slug,
        ...identity,
        ...checkingOwnTraspasoFlag(accountId, identity.movement_id, checkingIds),
      });
    }
  }
  return Object.freeze(uniqueDepositCandidatesByClaimKey([...out, ...loadCuentaVistaInternalTransferCredits(checkingIds)]));
}
