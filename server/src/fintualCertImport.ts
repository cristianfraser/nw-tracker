/**
 * Fintual "certificado de transacciones" → the v2 cert accounts (`fund_account.transactions`).
 *
 * The certificado (a CSV Fintual mails on request; ingest installs it from the inbox and sends
 * its transactions) is the only source of the exact cuota amounts per flow. This module owns the
 * v2 cert accounts (`import:fintual|cert|key=…`) and reconciles them against it, never deleting
 * or changing a curated movement (see `importFintualCertificado`).
 *
 * Deposit classification (personal vs APV-A state bonus) is resolved here at import time and
 * written to the `movements.flow_kind` column — never parsed from the note at runtime.
 */
import { fintualGoalByImportKey, fintualGoals } from "./fintualGoals.js";
import { BROKER_SETTLEMENT_WINDOW_DAYS } from "./brokerAdapter.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { db } from "./db.js";
import { assignDefaultAccountColor, keepingDefaultAccountColor } from "./defaultColors.js";
import { fintualGoalsKnownByNameOnly, learnFintualGoalName, raiseFintualGoalNameUnconfirmed } from "./fintualNamedGoals.js";
import { insertMovement } from "./movementWrites.js";
import type { FundAccountTransactionsApplyDetails, FundAccountTransactionsPayload } from "nw-tracker-contracts";
import { placeAccount } from "./accountPlacement.js";
import { DEPOSIT_FLOW_KIND_PERSONAL } from "./depositFlowKind.js";
import { aggregateFintualCertificado, type FintualCertificadoAggregateScan } from "./fintualCertificadoTransacciones.js";
import {
  FINTUAL_CERT_MOVEMENT_NOTE_PREFIX,
  assetGroupIdForFintualCertV2Notes,
  fintualCertV2SeriesKeyFromImportNotes,
  matchFintualCertificadoInvestment,
} from "./fintualCertV2.js";
import { backfillFintualCertValorCuotaFromScan } from "./fintualFundUnitDaily.js";
import {
  MOVEMENT_AMOUNT_COLUMNS_SQL,
  movementClpLegOrZero,
  type MovementAmountFields,
} from "./movementAmounts.js";
import { movementSourceKindSql } from "./flows/flowEvidence.js";

function excludeFromGroupTotalsForCategory(categorySlug: string): number {
  return categorySlug === "cuenta_corriente" || categorySlug === "cuenta_vista" ? 1 : 0;
}

/**
 * Find-or-create a v2 cert account by its `import:fintual|cert|key=…` note; refresh its metadata
 * and its place in the net-worth tree (the name and the asset group decide it).
 */
export function ensureFintualCertV2Account(importNotes: string): number {
  return db.transaction(() => {
    const id = writeFintualCertV2Account(importNotes);
    placeAccount(id);
    return id;
  })();
}

function writeFintualCertV2Account(importNotes: string): number {
  const goal = fintualGoalByImportKey(importNotes);
  if (!goal) throw new Error(`Unknown Fintual cert v2 notes: ${importNotes}`);
  const categorySlug = goal.categorySlug;
  const displayName = goal.name;
  const exclude = excludeFromGroupTotalsForCategory(categorySlug);
  const fundSeriesKey = fintualCertV2SeriesKeyFromImportNotes(importNotes);
  const bucketId = assetGroupIdForFintualCertV2Notes(importNotes);
  const row = db.prepare("SELECT id FROM accounts WHERE import_key = ?").get(importNotes) as
    | { id: number }
    | undefined;
  if (row) {
    keepingDefaultAccountColor(db, row.id, () =>
      db.prepare("UPDATE accounts SET name = ?, asset_group_id = ?, exclude_from_group_totals = ? WHERE id = ?").run(displayName, bucketId, exclude, row.id)
    );
    if (fundSeriesKey) db.prepare("UPDATE accounts SET fund_series_key = ? WHERE id = ?").run(fundSeriesKey, row.id);
    return row.id;
  }
  const r = db
    .prepare(
      "INSERT INTO accounts (asset_group_id, name, notes, import_key, exclude_from_group_totals, equity_ticker, fund_series_key) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(bucketId, displayName, importNotes, importNotes, exclude, null, fundSeriesKey);
  const id = Number(r.lastInsertRowid);
  assignDefaultAccountColor(db, id);
  return id;
}

function ensureAllFintualCertV2Accounts(): Record<string, number> {
  const byNote: Record<string, number> = {};
  for (const goal of fintualGoals()) byNote[goal.importKey] = ensureFintualCertV2Account(goal.importKey);
  return byNote;
}

type CertPlanRow = {
  importNote: string;
  ymd: string;
  amountClp: number;
  cuotasNet: number;
  /** Non-default deposit classification (state bonus / traspaso); NULL for a plain personal deposit. */
  flowKind: string | null;
  note: string;
};

/** Movements the certificado would produce, one per CSV flow row (no DB access). */
function certPlanRows(scan: FintualCertificadoAggregateScan): CertPlanRow[] {
  const out: CertPlanRow[] = [];
  for (const a of scan.sortedAggregates) {
    const importNote = matchFintualCertificadoInvestment(a.goalId, a.name);
    if (!importNote) continue;

    let impliedClp = a.clpNet;
    if (impliedClp === 0 && a.cuotasNet !== 0 && a.valorCuotaHint != null) {
      impliedClp = Math.round(a.cuotasNet * a.valorCuotaHint);
    }
    if (impliedClp === 0) continue;

    const medio = [...a.medios].sort().join("; ");
    // A plain personal deposit stays NULL in flow_kind — the sign of amount distinguishes deposit
    // vs withdrawal. Only the non-default kinds (state bonus / traspaso) are stored. The note is
    // human provenance only (goal / day / medio).
    const flowKind = a.flowKind === DEPOSIT_FLOW_KIND_PERSONAL ? null : a.flowKind;
    const note = `${FINTUAL_CERT_MOVEMENT_NOTE_PREFIX}|goal=${a.goalId}|day=${a.ymd}${medio ? `|medio=${medio}` : ""}`;
    out.push({ importNote, ymd: a.ymd, amountClp: impliedClp, cuotasNet: a.cuotasNet, flowKind, note });
  }
  return out;
}

/** Days of skew tolerated between a DB flow date and the cert settlement date. Manual entries and
 * mirror-merge transfers are dated the checking-outflow day (or when the user recorded them), while
 * the certificado uses the fund settlement day — typically 0–3 business days apart, either way. */
const CERT_MATCH_WINDOW_DAYS = BROKER_SETTLEMENT_WINDOW_DAYS;
/** A mail prints cuotas to four decimals. */
const CUOTAS_TOLERANCE = 0.0001;

type ExistingFlow = {
  movementId: number;
  accountId: number;
  ymd: string;
  /** Signed from the fund account's perspective: deposits +, withdrawals −. */
  signedClp: number;
  units: number | null;
  kind: "cert" | "single" | "transfer";
};

function dayDistance(a: string, b: string): number {
  return Math.abs(Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000));
}

/** All curated flows touching the account: single-leg rows plus signed transfer legs. */
function loadExistingFlows(accountIds: number[]): ExistingFlow[] {
  if (accountIds.length === 0) return [];
  const ph = accountIds.map(() => "?").join(",");
  const out: ExistingFlow[] = [];
  const singles = db
    .prepare(
      `SELECT id, account_id, occurred_on, units_delta, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, ${movementSourceKindSql("movements")} AS source_kind FROM movements
       WHERE account_id IN (${ph})`
    )
    .all(...accountIds) as ({ id: number; account_id: number; occurred_on: string; units_delta: number | null; source_kind: string } & MovementAmountFields)[];
  for (const r of singles) {
    out.push({
      movementId: r.id,
      accountId: r.account_id,
      ymd: r.occurred_on,
      signedClp: movementClpLegOrZero(r),
      units: r.units_delta,
      kind: r.source_kind === "broker_document" ? "cert" : "single",
    });
  }
  const transfers = db
    .prepare(
      `SELECT id, from_account_id, to_account_id, occurred_on, units_delta, ${MOVEMENT_AMOUNT_COLUMNS_SQL} FROM movements
       WHERE account_id IS NULL AND (from_account_id IN (${ph}) OR to_account_id IN (${ph}))`
    )
    .all(...accountIds, ...accountIds) as ({
    id: number;
    from_account_id: number | null;
    to_account_id: number | null;
    occurred_on: string;
    units_delta: number | null;
  } & MovementAmountFields)[];
  const idSet = new Set(accountIds);
  for (const r of transfers) {
    if (r.to_account_id != null && idSet.has(r.to_account_id)) {
      out.push({ movementId: r.id, accountId: r.to_account_id, ymd: r.occurred_on, signedClp: Math.abs(movementClpLegOrZero(r)), units: r.units_delta, kind: "transfer" });
    }
    if (r.from_account_id != null && idSet.has(r.from_account_id)) {
      out.push({ movementId: r.id, accountId: r.from_account_id, ymd: r.occurred_on, signedClp: -Math.abs(movementClpLegOrZero(r)), units: r.units_delta, kind: "transfer" });
    }
  }
  return out;
}

export type FintualCertImportResult = {
  accountsEnsured: number;
  /** Certificado rows covered by an existing flow (single-leg, transfer leg, or cert row). */
  matched: number;
  /** Certificado rows with no matching flow in the DB — added. */
  missing: { importNote: string; ymd: string; amountClp: number }[];
  /**
   * Certificado rows whose pesos and cuotas stand on an account a mail created under a goal's name: the
   * same goal, whose name nobody has confirmed. Not added, and the condition asks.
   */
  held: { importNote: string; ymd: string; amountClp: number; accountId: number }[];
  /** DB flows on the cert accounts that no certificado row matches (manual edits, older certs) — never modified. */
  dbOnly: { importNote: string; ymd: string; amountClp: number; kind: string }[];
  fundUnitRows: number;
};

/**
 * Reconcile the v2 Fintual cert accounts against the certificado's transactions.
 *
 * Non-destructive by design: existing curated movements are the source of truth and are never
 * deleted or modified. A certificado row counts as present when ANY existing flow on the account
 * matches it — a cert-note row, a plain single-leg row, or a transfer leg (mirror-merge / manual
 * entry; signed by direction) — with the exact amount within a ±CERT_MATCH_WINDOW_DAYS window
 * (transfer legs are dated the checking-outflow day, the cert the settlement day). Multiplicity
 * aware: each existing flow covers at most one cert row, nearest date first. Only cert rows no
 * flow covers are reported and added. DB flows the certificado does not cover are reported for
 * manual review. A report-only run is the ingest receiver's dry run (rolled back).
 */
export function importFintualCertificado(
  transactions: FundAccountTransactionsPayload["transactions"],
  opts?: { maxMonth?: string }
): FintualCertImportResult {
  const maxMonth = opts?.maxMonth ?? chileCalendarTodayYmd().slice(0, 7);
  const scan = aggregateFintualCertificado(transactions, maxMonth, matchFintualCertificadoInvestment);
  const plan = certPlanRows(scan);

  const reconcile = db.transaction(() => {
    const accountIdByNote = ensureAllFintualCertV2Accounts();
    // A row that carries a tracked goal's own id states a name of it.
    for (const t of transactions) learnFintualGoalName(t.investment.id, t.investment.name, "certificado");
    const ids = Object.values(accountIdByNote);
    const noteByAccount = new Map<number, string>();
    for (const [note, id] of Object.entries(accountIdByNote)) noteByAccount.set(id, note);

    const flows = loadExistingFlows(ids);
    const usedFlow = new Set<number>(); // index into flows

    // Greedy nearest-date matching, exact signed amount, multiplicity aware.
    const matchFlowFor = (accountId: number, ymd: string, signedClp: number): number | null => {
      let best: number | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const [i, f] of flows.entries()) {
        if (usedFlow.has(i)) continue;
        if (f.accountId !== accountId || f.signedClp !== signedClp) continue;
        const d = dayDistance(f.ymd, ymd);
        if (d > CERT_MATCH_WINDOW_DAYS) continue;
        if (d < bestDist) {
          best = i;
          bestDist = d;
          if (d === 0) break;
        }
      }
      return best;
    };

    let matched = 0;
    const missing: FintualCertImportResult["missing"] = [];
    const held: FintualCertImportResult["held"] = [];
    // A goal its mails booked under a name nobody has tied to this goal: its rows are the same money.
    const byName = fintualGoalsKnownByNameOnly();
    const namedFlows = new Set(loadExistingFlows(byName.map((a) => a.id)));
    // Sort plan by date so greedy matching consumes flows chronologically.
    const sortedPlan = [...plan].sort((a, b) => a.ymd.localeCompare(b.ymd));
    for (const p of sortedPlan) {
      const accountId = accountIdByNote[p.importNote];
      if (accountId == null) continue;
      const hit = matchFlowFor(accountId, p.ymd, p.amountClp);
      if (hit != null) {
        usedFlow.add(hit);
        matched += 1;
        continue;
      }
      const named = [...namedFlows].find(
        (f) =>
          f.signedClp === p.amountClp &&
          f.units != null &&
          Math.abs(Math.abs(f.units) - Math.abs(p.cuotasNet)) < CUOTAS_TOLERANCE &&
          dayDistance(f.ymd, p.ymd) <= CERT_MATCH_WINDOW_DAYS
      );
      if (named) {
        namedFlows.delete(named);
        held.push({ importNote: p.importNote, ymd: p.ymd, amountClp: p.amountClp, accountId: named.accountId });
        const goal = fintualGoalByImportKey(p.importNote)!;
        raiseFintualGoalNameUnconfirmed(byName.find((a) => a.id === named.accountId)!.name, [goal]);
        continue;
      }
      missing.push({ importNote: p.importNote, ymd: p.ymd, amountClp: p.amountClp });
      insertMovement({
        accountId,
        amount: p.amountClp,
        currency: HOME_CURRENCY,
        occurredOn: p.ymd,
        note: p.note,
        unitsDelta: p.cuotasNet !== 0 ? p.cuotasNet : null,
        flowKind: p.flowKind,
        evidence: { kind: "broker_document", documentKey: null, generatedNote: true },
      });
    }

    const dbOnly: FintualCertImportResult["dbOnly"] = [];
    for (const [i, f] of flows.entries()) {
      if (usedFlow.has(i)) continue;
      dbOnly.push({
        importNote: noteByAccount.get(f.accountId) ?? String(f.accountId),
        ymd: f.ymd,
        amountClp: f.signedClp,
        kind: f.kind,
      });
    }

    // Valor-cuota hints are additive/idempotent.
    const fundUnitRows = backfillFintualCertValorCuotaFromScan(scan, matchFintualCertificadoInvestment, false);

    return {
      accountsEnsured: ids.length,
      matched,
      missing,
      held,
      dbOnly,
      fundUnitRows,
    };
  });

  return reconcile();
}

export function applyFundAccountTransactions(payload: FundAccountTransactionsPayload): FundAccountTransactionsApplyDetails {
  const res = importFintualCertificado(payload.transactions, { maxMonth: payload.max_month ?? undefined });
  return {
    accounts_ensured: res.accountsEnsured,
    matched: res.matched,
    missing: res.missing.map((m) => ({ account: m.importNote, date: m.ymd, amount_clp: m.amountClp })),
    ...(res.held.length > 0 ? { held: res.held.map((h) => ({ account: h.importNote, date: h.ymd, amount_clp: h.amountClp, on_account_id: h.accountId })) } : {}),
    db_only: res.dbOnly.map((d) => ({ account: d.importNote, date: d.ymd, amount_clp: d.amountClp, kind: d.kind })),
    fund_unit_rows: res.fundUnitRows,
  };
}

