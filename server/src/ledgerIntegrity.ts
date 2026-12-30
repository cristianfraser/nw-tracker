/**
 * The nightly ledger integrity check (server task `ledger_integrity_check`, docs/invariants.md I1,
 * I2, I8; docs/invariant-checks-plan.md wave 3). Each section is a set of findings keyed as
 * conditions: a finding raises one notification while none of its key is open, and a key no longer
 * found is resolved. The findings concern history, so they never fail the step (plan §8 Q10); the
 * task fails only when a section cannot run.
 *
 * - **I1 units never go below zero** (`negative-units:<account>`): every account whose holding is
 *   counted in units — a stock (per broker: the shares held against each cash account, splits
 *   scaling every group, the `equityBrokerHoldings` rule), a coin, fund or AFP/AFC cuotas (the cuota
 *   and coin ledgers' rule, `ledgerUnitsDeltaForAccountMovement`) — replayed day by day; the first
 *   day a running count ends below zero is the finding. Days, not rows: a buy and a sale on one day
 *   may be stored in either order. Option contracts are signed by design and not checked.
 * - **I2 the checking anchor still derives** (`checking-anchor:<account>`): for every account with
 *   a cartola saldo on file, the anchor the newest cartola derives (`getCartolaDerivedAnchor`) must
 *   be the one on file (`ledgerAnchorHolds`) — the import guard's own `ledger_drift` test, asked every night instead of at
 *   the next cartola.
 * - **I8 links resolve** (`foreign-keys`, `flow-evidence`): `PRAGMA foreign_key_check` finds no
 *   row, and every live flow evidence row (`flow_evidence`, a polymorphic link with no foreign key)
 *   names a row that exists. Expense assignments are keyed by flow id since the flow model
 *   (migration 279 onwards), so the foreign-key check covers them; no stored `purchase_key` is a
 *   link any more (`flow_orphan_assignments` is an archive of the ones that resolved nothing).
 * - **I3's cuotas half** (`card-history:…`, `checkCardCuotas`).
 * - **A card's parts add up to what it owes** (`card-parts:<account>:<currency>`, `checkCardParts`): the previous
 *   facturación's unpaid part, the open cycle's purchases and the cuotas to come. A side that does not is drawn whole on
 *   the card's page, so this is where the difference is said.
 * - **S10 a deducted contribution was credited** (`contribution-credit:<afp|afc>:<month>`,
 *   `contributionCredits.ts`): a salary payslip's AFP or AFC deduction has its month credited at the
 *   fund, once the credit is due and from the fund's first credited month on file.
 * - **I7 «sin explicar» stays explained** (`unexplained-flows:<month>`, `flowsUnexplained.ts`): a
 *   closed month's flows-overview residual — what checking moved that no leg counts, less the known
 *   conversion costs — within {@link UNEXPLAINED_FLOWS_TOLERANCE_CLP}, from
 *   `UNEXPLAINED_FLOWS_START_MONTH` on and once each of the month's cartolas is on file (its
 *   movements are then all in, so one read decides, as for the other history sections). With no
 *   start month chosen the section judges nothing.
 * - **DJ 1890 against the app** (`bank-interest:<tax year>`, `f22/bankInterestCheck.ts`): the bank
 *   interest the SII states for a year is what the ledger and the banks' certificates give.
 * - **A savings account's rows say what they are** (`savings-row-kinds:<account>`, `savingsRows.ts`).
 * - **Money between the bank and an investment is on both sides** (`broker-lines:<broker>` for a bank line that names
 *   a broker, `brokerNamedLines.ts`; `broker-lines:withdrawals` for a withdrawal; `broker-lines:sent-back-wires` for a
 *   wire a credit may be the return of): only the recent ones, once the other side had time to arrive; the
 *   reconciliation page lists the others with their reason.
 * - **A move between own accounts is on both** (`own-transfer:<account>`, `oneSidedOwnTransfers.ts`).
 */
import { addDaysIso, LATE_DOCUMENT_RECENT_DAYS, monthEndUtcYmd } from "nw-tracker-contracts";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { hasOpenAppMessage, openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { reportCheckCompleted, reportCheckFailed } from "./checkFailures.js";
import { acknowledgedConditionKeys, conditionFactsAcknowledged } from "./conditionFacts.js";
import { accountProfileOptional, TERM_DEPOSIT_KIND } from "./accountProfile.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "./shareUnitsFlowKinds.js";
import { FLOW_KIND_OPENING_UNITS } from "./movementFlowType.js";
import { openingEntryCashAccountId } from "./positionOpeningHoldings.js";
import { getCartolaDerivedAnchor, ledgerAnchorHolds, storedCheckingLedgerAnchor } from "./checkingCartolaBalances.js";
import { listBrokerNamedLines, type BrokerNamedLine } from "./brokerNamedLines.js";
import { ccBilledCuotasIdentity, type CcBilledCuotasMonth } from "./ccBilledCuotasIdentity.js";
import { ccGlancePartsProblems } from "./ccGlance.js";
import { missingContributionCredits } from "./contributionCredits.js";
import { UNEXPLAINED_FLOWS_START_MONTH, UNEXPLAINED_FLOWS_TOLERANCE_CLP, unexplainedFlowsOff } from "./flowsUnexplained.js";
import { oneSidedOwnTransfers, type OneSidedOwnTransfer } from "./oneSidedOwnTransfers.js";
import { ownerRuts } from "./ownerRut.js";
import { classifyDepositsReconciliation, type DepositRedemptionRow, type SentBackWireRow } from "./flowsDepositsReconciliation.js";
import { bankDocumentsCover, bankDocumentsTouch } from "./bankDataCoverage.js";
import { MIRROR_PAIR_MAX_DAY_GAP } from "./movementMirrorPairs.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { CARTOLA_CHECKING_KIND_SLUGS } from "./accountRoles.js";
import { documentLateIsRecent, documentLateOn } from "./documentLateDays.js";
import { isGoalKnownByNameOnly } from "./fintualGoalUnits.js";
import { requireAt } from "./requireAt.js";
import { liveEvidenceSql } from "./flows/flowEvidence.js";
import { bankInterestYears, judgeBankInterest } from "./f22/bankInterestCheck.js";
import { dj1929YearsToJudge, judgeDj1929Brokers, type Dj1929BrokerVerdict } from "./dj1929/brokerCheck.js";
import {
  isMovementTransferRow,
  ledgerUnitsDeltaForAccountMovement,
  unitsDeltaForAccountMovement,
  type MovementUnitsDeltaRow,
} from "./movementTransfer.js";
import { SAVINGS_ROW_KINDS_KEY_PREFIX, savingsRowKindFindings } from "./savingsRows.js";
import { unitsText } from "./unitsText.js";

/** `facts`: closed by hand, the finding is raised again only when one is added (`conditionFacts.ts`); without them, every night. */
export type IntegrityFinding = { key: string; title: string; body: string; facts?: readonly string[] };

export type IntegritySection = {
  section: "units" | "anchor" | "links" | "card_cuotas" | "card_parts" | "contributions" | "unexplained" | "dj1929" | "bank_interest" | "savings_kinds" | "broker_lines" | "own_transfers";
  checked: number;
  findings: IntegrityFinding[];
  /** Open keys of the section's prefixes it did not judge this run: neither raised nor resolved. */
  held?: string[];
};

/** Below this a running count is negative: shares are stored to 1e-9, cuotas to 4 decimals, coins to 8. */
const NEGATIVE_EPS = { stock: 1e-6, cuota: 5e-5, coin: 1e-8 } as const;
const UNIT_DECIMALS = { stock: 9, cuota: 4, coin: 8 } as const;

type UnitsRow = MovementUnitsDeltaRow & { id: number; occurred_on: string };

const UNIT_ROW_COLUMNS = `id, occurred_on, account_id, from_account_id, to_account_id, units_delta, counter_units_delta, flow_kind`;

function accountName(id: number): string {
  const r = db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(id) as { name: string } | undefined;
  if (!r) throw new Error(`ledger integrity: account ${id} not found`);
  return r.name;
}

/** By day, a split before its day's trades (`stockSplitRows.ts`). */
function sortedRows(rows: UnitsRow[]): UnitsRow[] {
  const splitFirst = (r: UnitsRow) => (r.flow_kind === "stock_split" ? 0 : 1);
  return rows.sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || splitFirst(a) - splitFirst(b) || a.id - b.id);
}

/** Replays `rows` a day at a time; the first day ending with a group below `-eps`, or null. */
function firstNegativeDay(
  rows: UnitsRow[],
  step: (groups: Map<string, number>, row: UnitsRow) => void,
  eps: number
): { day: string; group: string; units: number } | null {
  const groups = new Map<string, number>();
  let day: string | null = null;
  for (const row of rows) {
    if (row.occurred_on !== day) {
      if (day != null) for (const [group, units] of groups) if (units < -eps) return { day, group, units };
      day = row.occurred_on;
    }
    step(groups, row);
  }
  if (day != null) for (const [group, units] of groups) if (units < -eps) return { day, group, units };
  return null;
}

/** A stock's shares per cash account on the other side of each trade (`equityBrokerHoldings.ts`). */
function stockStep(accountId: number) {
  return (groups: Map<string, number>, r: UnitsRow) => {
    const units = unitsDeltaForAccountMovement(r, accountId);
    if (units === 0) return;
    if (r.flow_kind === "stock_split") {
      const held = [...groups.values()].reduce((a, b) => a + b, 0);
      if (!(held > 0)) throw new Error(`ledger integrity: split ${r.id} on account ${accountId} with no shares held`);
      const ratio = (held + units) / held;
      for (const [k, v] of groups) groups.set(k, v * ratio);
      return;
    }
    let group = "no cash leg";
    if (r.flow_kind === FLOW_KIND_OPENING_UNITS) {
      const cash = openingEntryCashAccountId(r.id);
      if (cash != null) group = String(cash);
    } else if (isMovementTransferRow(r)) {
      const other = r.from_account_id === accountId ? r.to_account_id : r.from_account_id;
      if (other == null) throw new Error(`ledger integrity: transfer ${r.id} on account ${accountId} has no other endpoint`);
      group = String(other);
    }
    groups.set(group, (groups.get(group) ?? 0) + units);
  };
}

function ledgerStep(accountId: number) {
  return (groups: Map<string, number>, r: UnitsRow) => {
    groups.set("ledger", (groups.get("ledger") ?? 0) + ledgerUnitsDeltaForAccountMovement(r, accountId));
  };
}

export function checkNegativeUnits(): IntegritySection {
  // Accounts with a ticker are share or coin accounts whatever their ledger holds (the profile
  // reads a stock only once shares came in, so a sale with no buy before it would hide); the
  // others by their profile's quantity (cuotas).
  const accounts = db.prepare(`SELECT id, equity_ticker AS ticker FROM accounts ORDER BY id`).all() as { id: number; ticker: string | null }[];
  const shareKinds = BROKERAGE_SHARE_UNITS_FLOW_KINDS.map(() => "?").join(", ");
  const stockRows = db.prepare(
    `SELECT ${UNIT_ROW_COLUMNS} FROM movements
     WHERE (account_id = ? OR from_account_id = ? OR to_account_id = ?) AND flow_kind IN (${shareKinds})`
  );
  const ledgerRows = db.prepare(
    `SELECT ${UNIT_ROW_COLUMNS} FROM movements
     WHERE units_delta IS NOT NULL AND (account_id = ? OR from_account_id = ? OR to_account_id = ?)`
  );
  const findings: IntegrityFinding[] = [];
  let checked = 0;
  for (const { id, ticker } of accounts) {
    const profiled = accountProfileOptional(id)?.quantity.kind;
    const quantity = ticker != null && profiled !== "coin" ? "stock" : profiled;
    let negative: ReturnType<typeof firstNegativeDay>;
    let kind: keyof typeof NEGATIVE_EPS = "cuota";
    if (quantity === "stock") {
      kind = "stock";
      const rows = sortedRows(stockRows.all(id, id, id, ...BROKERAGE_SHARE_UNITS_FLOW_KINDS) as UnitsRow[]);
      negative = firstNegativeDay(rows, stockStep(id), NEGATIVE_EPS[kind]);
    } else if (isGoalKnownByNameOnly(id)) {
      // Its value is unknown until it is declared, so it has no quantity; its mails' cuotas still have to add up.
      negative = firstNegativeDay(sortedRows(ledgerRows.all(id, id, id) as UnitsRow[]), ledgerStep(id), NEGATIVE_EPS[kind]);
    } else if (quantity === "coin" || quantity === "cuota_ledger" || quantity === "fintual_goal") {
      if (quantity === "coin") kind = "coin";
      const rows = sortedRows(ledgerRows.all(id, id, id) as UnitsRow[]);
      negative = firstNegativeDay(rows, ledgerStep(id), NEGATIVE_EPS[kind]);
    } else continue;
    checked += 1;
    if (!negative) continue;
    const where =
      negative.group === "ledger"
        ? ""
        : negative.group === "no cash leg"
          ? " (rows with no cash leg)"
          : ` (held against ${accountName(Number(negative.group))})`;
    findings.push({
      key: `negative-units:${id}`,
      title: "Units below zero",
      body:
        `«${accountName(id)}» holds ${unitsText(negative.units, UNIT_DECIMALS[kind])} units at the end of ${negative.day}${where}: ` +
        (isGoalKnownByNameOnly(id)
          ? `its mails sell more cuotas than they buy — deposits older than the mailbox, or another goal's under an earlier name. Its value stays unknown until its certificado is imported.`
          : `more left than came in — a sale or withdrawal booked twice, or a buy, deposit or split missing before it.`),
    });
  }
  return { section: "units", checked, findings };
}

export function checkCheckingAnchors(): IntegritySection {
  const ids = (
    db.prepare(`SELECT DISTINCT account_id AS id FROM checking_cartola_imports WHERE saldo_final_clp IS NOT NULL ORDER BY 1`).all() as {
      id: number;
    }[]
  ).map((r) => r.id);
  const findings: IntegrityFinding[] = [];
  for (const id of ids) {
    const derived = getCartolaDerivedAnchor(id);
    const stored = storedCheckingLedgerAnchor(id);
    if (derived == null && stored == null) continue;
    if (derived != null && stored != null && ledgerAnchorHolds(stored, derived)) continue;
    findings.push({
      key: `checking-anchor:${id}`,
      title: "Checking ledger off its cartolas",
      body:
        stored == null
          ? `«${accountName(id)}» has cartolas on file but no ledger anchor: the next cartola would derive one around any row off its cartola.`
          : derived == null
            ? `«${accountName(id)}» has a ledger anchor (${stored.amount_clp} on ${stored.occurred_on}) the cartolas on file no longer derive.`
            : `«${accountName(id)}»: the newest cartola (${derived.period_month}) derives an anchor of ${derived.amount_clp} on ${derived.occurred_on}, ` +
              `the one on file is ${stored.amount_clp} on ${stored.occurred_on} (difference ${derived.amount_clp - stored.amount_clp}): ` +
              `a row differs from a cartola; the next cartola import will refuse it (ledger_drift).`,
    });
  }
  return { section: "anchor", checked: ids.length, findings };
}

/** The tables whose rows carry flow evidence: one per flow trigger spec (`flows/flowTriggerSpecs.ts`). */
const EVIDENCE_TABLES = ["movements", "cc_statement_lines", "cc_installment_purchases", "expense_entries", "income_entries"] as const;

export function checkLinks(): IntegritySection {
  const findings: IntegrityFinding[] = [];
  const fk = db.prepare(`PRAGMA foreign_key_check`).all() as { table: string; rowid: number | null; parent: string; fkid: number }[];
  if (fk.length > 0) {
    const byTable = new Map<string, number>();
    for (const r of fk) byTable.set(`${r.table} → ${r.parent}`, (byTable.get(`${r.table} → ${r.parent}`) ?? 0) + 1);
    findings.push({
      key: "foreign-keys",
      title: "Rows pointing at rows that are gone",
      body: `PRAGMA foreign_key_check: ${[...byTable].map(([t, n]) => `${t} (${n})`).join(", ")}; first: ${requireAt(fk, 0, "foreign key violation").table} rowid ${requireAt(fk, 0, "foreign key violation").rowid}.`,
    });
  }
  const unknown = db
    .prepare(
      `SELECT DISTINCT source_table AS t FROM flow_evidence e WHERE ${liveEvidenceSql("e")} AND source_table NOT IN (${EVIDENCE_TABLES.map(() => "?").join(", ")})`
    )
    .all(...EVIDENCE_TABLES) as { t: string }[];
  if (unknown.length > 0) throw new Error(`ledger integrity: flow evidence names unknown tables: ${unknown.map((u) => u.t).join(", ")}`);
  const dangling: string[] = [];
  for (const t of EVIDENCE_TABLES) {
    const rows = db
      .prepare(
        `SELECT e.source_row_id AS id FROM flow_evidence e
         WHERE e.source_table = ? AND NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.id = e.source_row_id)`
      )
      .all(t) as { id: number }[];
    if (rows.length > 0) dangling.push(`${t}: ${rows.length} (first id ${requireAt(rows, 0, "dangling evidence row").id})`);
  }
  if (dangling.length > 0) {
    findings.push({
      key: "flow-evidence",
      title: "Flow evidence naming rows that are gone",
      body: `Live flow evidence whose row no longer exists — ${dangling.join("; ")}: the flow keeps assignments for money no row records.`,
    });
  }
  return { section: "links", checked: fk.length + EVIDENCE_TABLES.length, findings };
}

export type LedgerIntegrityResult = {
  sections: IntegritySection[];
  /** Sections that could not run: why, one line each (their keys are neither raised nor resolved). */
  failed: string[];
  raised: string[];
  resolved: string[];
};

/**
 * I3, the cuotas half: every closed facturación of every card bills exactly its ledger's cuotas
 * (`ccBilledCuotasIdentity`, nota-cancelled plans set aside by their structured state). The owed walk
 * at each close against the printed saldo is not checked: no stored figure is proven to equal it.
 */
export function checkCardCuotas(): IntegritySection {
  const cards = db.prepare(`SELECT DISTINCT account_id AS id FROM cc_statements ORDER BY account_id`).all() as { id: number }[];
  const findings: IntegrityFinding[] = [];
  let checked = 0;
  for (const { id } of cards) {
    const months = ccBilledCuotasIdentity(id);
    checked += months.length;
    findings.push(...cardCuotaFindings(id, accountName(id), months));
  }
  return { section: "card_cuotas", checked, findings };
}

/** One finding per facturación stream whose billed cuotas leave a residual the plans do not explain. */
export function cardCuotaFindings(accountId: number, name: string, months: readonly CcBilledCuotasMonth[]): IntegrityFinding[] {
  return months
    .filter((m) => m.unexplained !== 0)
    .map((m) => ({
      key: `card-history:${accountId}:${m.billing_month}${m.currency ? `:${m.currency}` : ""}`,
      title: "Card cuotas differ from the statement",
      body:
        `${name}, facturación ${m.billing_month}${m.currency ? ` (${m.currency.toUpperCase()})` : ""}: ` +
        `the statement bills ${m.billed} in cuotas, the plans ${m.cuota_a_pagar}` +
        `${m.cancelled !== 0 ? ` (nota-cancelled ${m.cancelled})` : ""}; ${m.unexplained} unexplained.`,
    }));
}

export function checkCardParts(): IntegritySection {
  const cards = db.prepare(`SELECT DISTINCT account_id AS id FROM cc_statements ORDER BY account_id`).all() as { id: number }[];
  return {
    section: "card_parts",
    checked: cards.length,
    findings: cards.flatMap(({ id }) =>
      ccGlancePartsProblems(id).map((p) => ({
        key: `card-parts:${id}:${p.currency}`,
        title: "A card's parts do not add up to what it owes",
        body:
          `${accountName(id)}: ${p.detail}. A purchase or a payment counted twice, or a statement missing, is the usual cause: ` +
          `compare the card's open lines with the bank's own list. A refund larger than what is left to pay also reads this way until the next close.`,
      }))
    ),
  };
}

/** S10: every salary payslip month that deducted an AFP or AFC contribution the fund never credited. */
export function checkContributionCredits(todayYmd = chileCalendarTodayYmd()): IntegritySection {
  const missing = missingContributionCredits(todayYmd);
  const months = db
    .prepare(`SELECT COUNT(DISTINCT period_month) AS n FROM payroll_work_earnings WHERE jurisdiction = 'cl' AND earning_type = 'salary'`)
    .get() as { n: number };
  return {
    section: "contributions",
    checked: months.n,
    findings: missing.map((m) => ({
      key: `contribution-credit:${m.fund}:${m.period_month}`,
      title: m.fund === "afp" ? "AFP contribution not credited" : "AFC contribution not credited",
      body:
        `The ${m.period_month} payslip deducted ${m.deducted} pesos for the ${m.fund.toUpperCase()}, and no contribution ` +
        `for that month is credited at the ${m.fund.toUpperCase()}: an employer that did not pay it in, or a certificate not read.`,
    })),
  };
}

/** I7: every judged month whose «sin explicar» is not explained by the known conversion costs. */
export function checkUnexplainedFlows(
  startMonth: string | null = UNEXPLAINED_FLOWS_START_MONTH,
  todayYmd = chileCalendarTodayYmd()
): IntegritySection {
  if (startMonth == null) return { section: "unexplained", checked: 0, findings: [] };
  const { checked, off } = unexplainedFlowsOff(startMonth, todayYmd);
  return {
    section: "unexplained",
    checked,
    findings: off.map((m) => ({
      key: `unexplained-flows:${m.month}`,
      title: "Unexplained money in checking",
      body:
        `${m.month}: checking moved ${Math.round(m.residual)} pesos that no income, expense, deposit or card leg ` +
        `accounts for (beyond ${UNEXPLAINED_FLOWS_TOLERANCE_CLP}; «sin explicar» ${Math.round(m.cash_unexplained)}, ` +
        `known conversion costs ${Math.round(m.known_costs)}): a movement counted twice or on no leg.`,
    })),
  };
}

/**
 * The DJ 1929 broker invariant (`dj1929/brokerCheck.ts`): every stored broker file of a year whose
 * F22 is not filed, against a fresh build. Only a year compared and agreeing resolves its key; a
 * year not compared (blocked, open) or no longer judged (filed) holds its open keys.
 */
export function checkDj1929Brokers(
  todayYmd = chileCalendarTodayYmd(),
  verdicts: readonly Dj1929BrokerVerdict[] = dj1929YearsToJudge().flatMap((y) => judgeDj1929Brokers(y, todayYmd))
): IntegritySection {
  const agreeing = new Set(verdicts.filter((v) => v.status === "agrees").map((v) => v.key));
  const differing = verdicts.filter((v) => v.status === "differs");
  const differingKeys = new Set(differing.map((v) => v.key));
  return {
    section: "dj1929",
    checked: verdicts.filter((v) => v.status !== "not_compared").length,
    findings: differing.map((v) => ({ key: v.key, title: v.title, body: v.body })),
    held: openAppMessageKeys("dj1929-broker:").filter((k) => !agreeing.has(k) && !differingKeys.has(k)),
  };
}

/** DJ 1890 against the ledger and the certificates (`f22/bankInterestCheck.ts`), every year that has one. */
export function checkBankInterest(todayYmd = chileCalendarTodayYmd()): IntegritySection {
  const verdicts = bankInterestYears().flatMap((y) => judgeBankInterest(y, todayYmd) ?? []);
  return {
    section: "bank_interest",
    checked: verdicts.filter((v) => v.status !== "not_compared").length,
    findings: verdicts.filter((v) => v.status === "differs").map((v) => ({ key: v.key, title: v.title, body: v.body, facts: v.facts })),
    held: verdicts.filter((v) => v.status === "not_compared").map((v) => v.key),
  };
}

const BROKER_LINES_KEY_PREFIX = "broker-lines:";

/** The day the money of a movement can no longer arrive: the income filter's own window, whichever side is missing. */
const arrivalOver = (day: string): string => addDaysIso(day, MATCH_WINDOWS.net_worth_capital_return.daysAfter);

/**
 * Money between the bank and an investment account with one side missing, once the other had time to arrive:
 *  - bank lines that name a broker and have no movement of it: one finding per broker, with counts. A line inside the
 *    broker's history is judged at once; one after its last movement waits for the window, since its document may be
 *    on its way;
 *  - withdrawals with no bank credit, or with credits nothing proves are theirs: one finding;
 *  - wires to a fund that funded no deposit, while a credit may be their return: one finding.
 *
 * Only recent ones, by {@link LATE_DOCUMENT_RECENT_DAYS}: an old hole may have no document left to bring, and a
 * finding closed by hand would open again every night. A line counts from its day; a withdrawal from the day the
 * cartola that ends its window is late, or one whose cartola came last would be old before it could be judged.
 */
export function checkBrokerLines(
  lines: readonly BrokerNamedLine[] = listBrokerNamedLines(),
  todayYmd = chileCalendarTodayYmd(),
  page: { redemptions: readonly DepositRedemptionRow[]; sent_back_wires: readonly SentBackWireRow[] } = classifyDepositsReconciliation()
): IntegritySection {
  const { redemptions } = page;
  const since = addDaysIso(todayYmd, -LATE_DOCUMENT_RECENT_DAYS);
  const byBroker = new Map<string, BrokerNamedLine[]>();
  for (const l of lines) {
    if (l.occurred_on < since) continue;
    if (l.reason === "no_matching_row" || (l.reason === "after_last_document" && arrivalOver(l.occurred_on) < todayYmd)) {
      byBroker.set(l.broker, [...(byBroker.get(l.broker) ?? []), l]);
    }
  }
  const withdrawals = redemptions.filter((r) => withdrawalIsOverdue(r, todayYmd));
  const waiting = withdrawals.filter((r) => r.status === "unlinked_for_person").length;
  const maybeBack = page.sent_back_wires.filter((w) => w.offers.length > 0 && w.occurred_on >= since && arrivalOver(w.occurred_on) < todayYmd);
  return {
    section: "broker_lines",
    checked: lines.length + redemptions.length + page.sent_back_wires.length,
    findings: [
      ...[...byBroker].map(([broker, own]) => {
        const credits = own.filter((l) => l.amount_clp > 0).length;
        return {
          key: `${BROKER_LINES_KEY_PREFIX}${broker}`,
          title: "Bank movements of a broker that its ledger does not have",
          body:
            `${own.length} bank movement${own.length === 1 ? " names" : "s name"} ${broker} (${credits} in, ${own.length - credits} out, ` +
            `${daySpan(own)}) in the last ${LATE_DOCUMENT_RECENT_DAYS} days with no movement of ${broker} as the other side, though its document had time to arrive. ` +
            `A withdrawal with no document leaves units the fund no longer has; a deposit with none leaves them out. ` +
            `/flows/deposits/reconciliation lists them, and any older ones: bring the broker's document, or enter the movement by hand on its account.`,
        };
      }),
      ...(withdrawals.length === 0
        ? []
        : [
            {
              key: `${BROKER_LINES_KEY_PREFIX}withdrawals`,
              title: "Withdrawals from an investment with no bank credit",
              body:
                `${withdrawals.length} withdrawal${withdrawals.length === 1 ? "" : "s"} (${daySpan(withdrawals)}) ` +
                `had time to reach the bank: ${withdrawals.length - waiting} with no credit in its documents, ${waiting} whose credit nothing proves. ` +
                `/flows/deposits/reconciliation lists them. If the money went elsewhere, correct the withdrawal; if a credit is its arrival, say so there, where each withdrawal lists the credits that fit it, or pair the two in /panel/mirror-pairs. A savings withdrawal taken in cash is said there too. One nobody settles ends ${LATE_DOCUMENT_RECENT_DAYS} days after its last cartola would have been late.`,
            },
          ]),
      ...(maybeBack.length === 0
        ? []
        : [
            {
              key: `${BROKER_LINES_KEY_PREFIX}sent-back-wires`,
              title: "Wires to a fund that the bank may have sent back",
              body:
                `${maybeBack.length} wire${maybeBack.length === 1 ? "" : "s"} to a fund (${daySpan(maybeBack)}) funded no deposit on file, and a credit of the same pesos came into the same account within ${MATCH_WINDOWS.net_worth_capital_return.daysAfter} days. ` +
                `The credit counts as income until a person says it is the wire sent back. /flows/deposits/reconciliation lists each wire with its credits: confirm the one it is, or say it is not. ` +
                `If the fund did receive the money, bring its document. One nobody settles ends ${LATE_DOCUMENT_RECENT_DAYS} days after the wire.`,
            },
          ]),
    ],
  };
}

const OWN_TRANSFER_KEY_PREFIX = "own-transfer:";

/**
 * Bank lines that name an own account with no other side on file (`oneSidedOwnTransfers.ts`), one finding per account of
 * the line. Only recent ones, counted as a withdrawal is, and once the other side should be on file: the accounts it may
 * be on have documents for the days a pair could be on, or the last of those is late. An account whose cartolas stopped
 * is not waited for.
 */
export function checkOwnTransfers(
  lines: readonly OneSidedOwnTransfer[] = oneSidedOwnTransfers(),
  todayYmd = chileCalendarTodayYmd(),
  ownerKnown = ownerRuts() != null
): IntegritySection {
  const byAccount = new Map<number, OneSidedOwnTransfer[]>();
  for (const l of lines) if (ownTransferIsOverdue(l, todayYmd)) byAccount.set(l.account_id, [...(byAccount.get(l.account_id) ?? []), l]);
  return {
    section: "own_transfers",
    checked: lines.length,
    findings: [...byAccount].map(([accountId, own]) => {
      const credits = own.filter((l) => l.amount_clp > 0).length;
      return {
        key: `${OWN_TRANSFER_KEY_PREFIX}${accountId}`,
        title: `Transfers between your own accounts with one side only: ${accountName(accountId)}`,
        body:
          accountKindSlugForAccountId(accountId) === TERM_DEPOSIT_KIND
            ? `${own.length} opening${own.length === 1 ? " or payout" : "s or payouts"} of a term deposit (${credits} in, ${own.length - credits} out, ${daySpan(own)}) ${own.length === 1 ? "has" : "have"} no checking line that names the deposit. ` +
              `/flows/deposits/reconciliation lists them. Pair the two sides in /panel/mirror-pairs, or bring the statement of the account that paid it or was paid.`
            : `${own.length} bank movement${own.length === 1 ? " names" : "s name"} an account of yours as the other side (${credits} in, ${own.length - credits} out, ${daySpan(own)}) and no movement on file is it. ` +
              `Until then a credit may count as income and a debit as spending. /flows/deposits/reconciliation lists them. ` +
              `Pair the two sides in /panel/mirror-pairs, bring the other account's document, add that account if the app does not have it, or classify the movement if it is something else.`,
      };
    }),
    // With the owner's RUT unknown, a line that prints it names nobody: an open condition is neither kept nor ended by that.
    held: ownerKnown ? [] : openAppMessageKeys(OWN_TRANSFER_KEY_PREFIX),
  };
}

function ownTransferIsOverdue(l: OneSidedOwnTransfer, todayYmd: string): boolean {
  const [from, to] = l.amount_clp < 0 ? [l.occurred_on, addDaysIso(l.occurred_on, MIRROR_PAIR_MAX_DAY_GAP)] : [addDaysIso(l.occurred_on, -MIRROR_PAIR_MAX_DAY_GAP), l.occurred_on];
  if (to >= todayYmd || !documentLateIsRecent("checking_cartola", to.slice(0, 7), todayYmd)) return false;
  return bankDocumentsDue(l.others, from, to, todayYmd);
}

/**
 * Whether the documents of the accounts that may hold a movement of `from`–`to` should all be on file: they cover those
 * days, or the last one is late. An account with no document near those days is not waited for once another's cover them.
 */
function bankDocumentsDue(accountIds: readonly number[], from: string, to: string, todayYmd: string): boolean {
  const reaching = accountIds.filter(
    (id) => CARTOLA_CHECKING_KIND_SLUGS.has(accountKindSlugForAccountId(id) ?? "") && bankDocumentsTouch(id, addDaysIso(from, -LATE_DOCUMENT_RECENT_DAYS), to)
  );
  const covered = reaching.filter((id) => bankDocumentsCover(id, from, to));
  const late = todayYmd >= documentLateOn("checking_cartola", to.slice(0, 7));
  return covered.length === reaching.length && covered.length > 0 ? true : late;
}

const daySpan = (rows: readonly { occurred_on: string }[]): string => {
  const days = rows.map((r) => r.occurred_on).sort();
  return `${requireAt(days, 0, "first day")} to ${requireAt(days, days.length - 1, "last day")}`;
};

/**
 * Whether a withdrawal's credit should be on file and is not, or waits for a person. A missing statement is a late
 * document's to say, and a retiro written from its mail has its own condition (`retiro-unlisted:`).
 */
function withdrawalIsOverdue(r: DepositRedemptionRow, todayYmd: string): boolean {
  if (r.status !== "unlinked_checking_present" && r.status !== "unlinked_for_person") return false;
  const month = r.occurred_on.slice(0, 7);
  const byMonth = MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(accountKindSlugForAccountId(r.account_id) ?? "");
  const [from, to] = byMonth ? [`${month}-01`, monthEndUtcYmd(month)] : [r.occurred_on, arrivalOver(r.occurred_on)];
  if (to >= todayYmd || !documentLateIsRecent("checking_cartola", to.slice(0, 7), todayYmd)) return false;
  if (db.prepare(`SELECT 1 FROM fintual_synthetic_retiro_transfers WHERE movement_id = ? AND confirmed_on IS NULL`).get(r.movement_id) != null) return false;
  if (r.status === "unlinked_for_person") return true;
  // The page reads coverage from the cuenta corriente, by month. The credit may be on any cartola account that still
  // got documents then, and the days after a month end need their own; one whose
  // document is late already waits no longer, or an account that closed would hold this for ever.
  const reaching = listMovementBalanceCashAccountIds().filter(
    (id) => CARTOLA_CHECKING_KIND_SLUGS.has(accountKindSlugForAccountId(id) ?? "") && bankDocumentsTouch(id, addDaysIso(from, -LATE_DOCUMENT_RECENT_DAYS), to)
  );
  const covered = reaching.filter((id) => bankDocumentsCover(id, from, to));
  return covered.length > 0 && (covered.length === reaching.length || todayYmd >= documentLateOn("checking_cartola", to.slice(0, 7)));
}

/** One section: what it checks, the key prefixes it settles, and the check. */
export type LedgerIntegritySectionSpec = {
  section: IntegritySection["section"];
  prefixes: readonly string[];
  run: () => IntegritySection;
};

const SECTIONS: readonly LedgerIntegritySectionSpec[] = [
  { section: "units", prefixes: ["negative-units:"], run: checkNegativeUnits },
  { section: "anchor", prefixes: ["checking-anchor:"], run: checkCheckingAnchors },
  { section: "links", prefixes: ["foreign-keys", "flow-evidence"], run: checkLinks },
  { section: "card_cuotas", prefixes: ["card-history:"], run: checkCardCuotas },
  { section: "card_parts", prefixes: ["card-parts:"], run: checkCardParts },
  { section: "contributions", prefixes: ["contribution-credit:"], run: () => checkContributionCredits() },
  { section: "unexplained", prefixes: ["unexplained-flows:"], run: () => checkUnexplainedFlows() },
  { section: "dj1929", prefixes: ["dj1929-broker:"], run: () => checkDj1929Brokers() },
  { section: "bank_interest", prefixes: ["bank-interest:"], run: () => checkBankInterest() },
  { section: "savings_kinds", prefixes: [SAVINGS_ROW_KINDS_KEY_PREFIX], run: () => ({ section: "savings_kinds", ...savingsRowKindFindings() }) },
  { section: "broker_lines", prefixes: [BROKER_LINES_KEY_PREFIX], run: () => checkBrokerLines() },
  { section: "own_transfers", prefixes: [OWN_TRANSFER_KEY_PREFIX], run: () => checkOwnTransfers() },
];

/**
 * Runs every section and settles the conditions: a found key without an open notification raises
 * one, an open one gets the finding's present text, an open key of a section that ran and no longer
 * finds it is resolved. A section that throws
 * leaves its own keys alone and is listed in `failed`, and raises `check-failed:ledger-integrity:<section>`
 * (once while open; the section's next run that completes ends it); the others settle. `dryRun`:
 * nothing raised or resolved. `sections`: tests.
 */
export function runLedgerIntegrityCheck(
  opts: { dryRun: boolean },
  sections: readonly LedgerIntegritySectionSpec[] = SECTIONS
): LedgerIntegrityResult {
  const ran: IntegritySection[] = [];
  const failed: string[] = [];
  const settledPrefixes: string[] = [];
  for (const s of sections) {
    let result: IntegritySection;
    try {
      result = s.run();
    } catch (err) {
      failed.push(`${s.section}: ${err instanceof Error ? err.message : String(err)}`);
      reportCheckFailed("ledger-integrity", s.section, err, { dryRun: opts.dryRun });
      continue;
    }
    ran.push(result);
    settledPrefixes.push(...s.prefixes);
    reportCheckCompleted("ledger-integrity", s.section, { dryRun: opts.dryRun });
  }
  const found = new Map(ran.flatMap((s) => s.findings).map((f) => [f.key, f]));
  const held = new Set(ran.flatMap((s) => s.held ?? []));
  const raised: string[] = [];
  const resolved: string[] = [];
  for (const f of found.values()) {
    const wouldRaise = opts.dryRun && !hasOpenAppMessage(f.key) && !(f.facts && conditionFactsAcknowledged(f.key, f.facts, true));
    if (raiseConditionOnce(f.key, f.title, f.body, { dryRun: opts.dryRun, facts: f.facts }) || wouldRaise) raised.push(f.key);
  }
  for (const prefix of settledPrefixes) {
    for (const key of openAppMessageKeys(prefix)) {
      if (found.has(key) || held.has(key)) continue;
      resolved.push(key);
      resolveAppMessages(key, opts.dryRun);
    }
    // One closed by hand that is over: its facts are forgotten, so the next occurrence is news.
    for (const key of acknowledgedConditionKeys(prefix)) if (!found.has(key) && !held.has(key)) resolveAppMessages(key, opts.dryRun);
  }
  return { sections: ran, failed, raised, resolved };
}
