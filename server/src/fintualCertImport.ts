/**
 * Fintual "certificado de transacciones" → the v2 cert accounts (`fund_account.transactions`).
 *
 * The certificado (a CSV Fintual mails on request; ingest installs it from the inbox and sends
 * its transactions) is the only source of the exact cuota amounts per flow. This module owns the
 * goals' accounts (`import:fintual|cert|key=…`, `import:fintual|goal=…`) and reconciles them against it,
 * never deleting a movement or changing what one states (see `importFintualCertificado`).
 *
 * Deposit classification (personal vs APV-A state bonus) is resolved here at import time and
 * written to the `movements.flow_kind` column — never parsed from the note at runtime.
 */
import { fintualGoalById, fintualGoalByImportKey, fintualGoals, isDocumentGoal } from "./fintualGoals.js";
import { BROKER_SETTLEMENT_WINDOW_DAYS } from "./brokerAdapter.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { db } from "./db.js";
import { assignDefaultAccountColor, keepingDefaultAccountColor } from "./defaultColors.js";
import { fintualGoalsKnownByNameOnly, learnFintualGoalName, raiseFintualGoalNameUnconfirmed } from "./fintualNamedGoals.js";
import { insertMovement, restateMovementKind, setMovementUnits } from "./movementWrites.js";
import type { FundAccountTransactionsPayload } from "nw-tracker-contracts";
import { placeAccount } from "./accountPlacement.js";
import { DEPOSIT_FLOW_KIND_PERSONAL } from "./depositFlowKind.js";
import { aggregateFintualCertificado, type FintualCertificadoAggregateScan, type GoalToImportNote } from "./fintualCertificadoTransacciones.js";
import {
  FINTUAL_CERT_MOVEMENT_NOTE_PREFIX,
  assetGroupIdForFintualCertV2Notes,
  fintualCertV2SeriesKeyFromImportNotes,
  matchFintualCertificadoInvestment,
} from "./fintualCertV2.js";
import { certificadoRowEvidence } from "./fintualCertificadoRows.js";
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

/** A row of the certificado that moves money or cuotas. */
export type CertPlanRow = {
  importNote: string;
  goalId: string;
  ymd: string;
  amountClp: number;
  cuotasNet: number;
  /** Non-default deposit classification (state bonus / traspaso); NULL for a plain personal deposit. */
  flowKind: string | null;
  note: string;
};

/** Movements the certificado would produce, one per CSV flow row, by day (no DB access). */
export function certPlanRows(scan: FintualCertificadoAggregateScan, matchGoal: GoalToImportNote): CertPlanRow[] {
  const out: CertPlanRow[] = [];
  for (const a of scan.sortedAggregates) {
    const importNote = matchGoal(a.goalId, a.name);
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
    out.push({ importNote, goalId: a.goalId, ymd: a.ymd, amountClp: impliedClp, cuotasNet: a.cuotasNet, flowKind, note });
  }
  return out.sort((a, b) => a.ymd.localeCompare(b.ymd));
}

/** Days of skew tolerated between a DB flow date and the cert settlement date. Manual entries and
 * mirror-merge transfers are dated the checking-outflow day (or when the user recorded them), while
 * the certificado uses the fund settlement day — typically 0–3 business days apart, either way. */
const CERT_MATCH_WINDOW_DAYS = BROKER_SETTLEMENT_WINDOW_DAYS;
/** A mail prints cuotas to four decimals. */
const CUOTAS_TOLERANCE = 0.0001;

export type ExistingFlow = {
  movementId: number;
  accountId: number;
  ymd: string;
  /** Signed from the fund account's perspective: deposits +, withdrawals −. */
  signedClp: number;
  units: number | null;
  kind: "cert" | "single" | "transfer";
  flowKind: string | null;
  /** The other end of a transfer. */
  otherAccountId: number | null;
};

function dayDistance(a: string, b: string): number {
  return Math.abs(Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000));
}

/** All curated flows touching the account: single-leg rows plus signed transfer legs. */
export function loadExistingFlows(accountIds: number[]): ExistingFlow[] {
  if (accountIds.length === 0) return [];
  const ph = accountIds.map(() => "?").join(",");
  const out: ExistingFlow[] = [];
  const singles = db
    .prepare(
      `SELECT id, account_id, occurred_on, units_delta, flow_kind, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, ${movementSourceKindSql("movements")} AS source_kind FROM movements
       WHERE account_id IN (${ph})`
    )
    .all(...accountIds) as ({ id: number; account_id: number; occurred_on: string; units_delta: number | null; flow_kind: string | null; source_kind: string } & MovementAmountFields)[];
  for (const r of singles) {
    out.push({
      movementId: r.id,
      accountId: r.account_id,
      ymd: r.occurred_on,
      signedClp: movementClpLegOrZero(r),
      units: r.units_delta,
      kind: r.source_kind === "broker_document" ? "cert" : "single",
      flowKind: r.flow_kind,
      otherAccountId: null,
    });
  }
  const transfers = db
    .prepare(
      `SELECT id, from_account_id, to_account_id, occurred_on, units_delta, counter_units_delta, flow_kind, ${MOVEMENT_AMOUNT_COLUMNS_SQL} FROM movements
       WHERE account_id IS NULL AND (from_account_id IN (${ph}) OR to_account_id IN (${ph}))`
    )
    .all(...accountIds, ...accountIds) as ({
    id: number;
    from_account_id: number | null;
    to_account_id: number | null;
    occurred_on: string;
    units_delta: number | null;
    counter_units_delta: number | null;
    flow_kind: string | null;
  } & MovementAmountFields)[];
  const idSet = new Set(accountIds);
  for (const r of transfers) {
    if (r.to_account_id != null && idSet.has(r.to_account_id)) {
      out.push({ movementId: r.id, accountId: r.to_account_id, ymd: r.occurred_on, signedClp: Math.abs(movementClpLegOrZero(r)), units: r.counter_units_delta ?? r.units_delta, kind: "transfer", flowKind: r.flow_kind, otherAccountId: r.from_account_id });
    }
    if (r.from_account_id != null && idSet.has(r.from_account_id)) {
      out.push({ movementId: r.id, accountId: r.from_account_id, ymd: r.occurred_on, signedClp: -Math.abs(movementClpLegOrZero(r)), units: r.units_delta, kind: "transfer", flowKind: r.flow_kind, otherAccountId: r.to_account_id });
    }
  }
  return out;
}

/** The flows a certificado row is on file as: one, or the parts it was paid in. */
export type CertRowOnFile = readonly [ExistingFlow, ...ExistingFlow[]];

/** The cuotas of a row's flows together, signless; null when one states none. */
export function cuotasOf(flows: readonly ExistingFlow[]): number | null {
  return flows.reduce<number | null>((sum, f) => (sum == null || f.units == null ? null : sum + Math.abs(f.units)), 0);
}

/** Both signless: a transfer states how many cuotas it moved, its legs say which way. */
export const sameCuotas = (a: number, b: number): boolean => Math.abs(Math.abs(a) - Math.abs(b)) < CUOTAS_TOLERANCE;

/**
 * Which flow on file each row of the certificado is, one to one: the same pesos within the settlement
 * window, the nearest day first. Two flows of one amount days apart are told apart by their cuotas, so
 * the flows that state the row's cuotas are taken first, then those that state none, then the rest.
 * Last, the flows left of one day together: a withdrawal over a bank's limit for one transfer is a row per credit
 * the bank received, and is the row whose pesos and cuotas they add up to.
 */
export function matchCertRowsToFlows(rows: readonly CertPlanRow[], flows: readonly ExistingFlow[], accountOf: (row: CertPlanRow) => number | null): Map<CertPlanRow, CertRowOnFile> {
  const matched = new Map<CertPlanRow, CertRowOnFile>();
  const used = new Set<ExistingFlow>();
  const passes: ((row: CertPlanRow, flow: ExistingFlow) => boolean)[] = [
    (row, f) => f.units != null && sameCuotas(f.units, row.cuotasNet),
    (_row, f) => f.units == null,
    () => true,
  ];
  for (const fits of passes) {
    for (const row of rows) {
      if (matched.has(row)) continue;
      let best: ExistingFlow | null = null;
      let bestDays = CERT_MATCH_WINDOW_DAYS + 1;
      for (const f of flows) {
        if (used.has(f) || f.accountId !== accountOf(row) || f.signedClp !== row.amountClp || !fits(row, f)) continue;
        const days = dayDistance(f.ymd, row.ymd);
        if (days < bestDays) [best, bestDays] = [f, days];
      }
      if (best == null) continue;
      matched.set(row, [best]);
      used.add(best);
    }
  }
  const partsOf = new Map<string, ExistingFlow[]>();
  for (const f of flows) {
    if (used.has(f) || f.units == null) continue;
    const key = `${f.accountId}|${f.ymd}|${Math.sign(f.signedClp)}`;
    partsOf.set(key, [...(partsOf.get(key) ?? []), f]);
  }
  const groups = [...partsOf.values()].flatMap(([first, ...rest]) => (first && rest.length > 0 ? [{ first, all: [first, ...rest] as const }] : []));
  for (const row of rows) {
    if (matched.has(row)) continue;
    const whole = groups
      .filter(({ first, all }) => !used.has(first) && first.accountId === accountOf(row) && dayDistance(first.ymd, row.ymd) <= CERT_MATCH_WINDOW_DAYS && all.reduce((sum, f) => sum + f.signedClp, 0) === row.amountClp && sameCuotas(cuotasOf(all) ?? 0, row.cuotasNet))
      .sort((a, b) => dayDistance(a.first.ymd, row.ymd) - dayDistance(b.first.ymd, row.ymd))[0];
    if (!whole) continue;
    matched.set(row, whole.all);
    for (const f of whole.all) used.add(f);
  }
  return matched;
}

type CertRowRef = { importNote: string; ymd: string; amountClp: number };

export type FintualCertImportResult = {
  accountsEnsured: number;
  /** Certificado rows covered by an existing flow (single-leg, transfer leg, or cert row). */
  matched: number;
  /** Certificado rows with no matching flow in the DB — added. */
  missing: CertRowRef[];
  /** Matched flows that stated no cuotas, given the certificado's. */
  filled: CertRowRef[];
  /** Matched flows whose cuotas on file are not the certificado's — never modified. */
  differs: (CertRowRef & { onFile: number; stated: number })[];
  /**
   * Certificado rows whose pesos and cuotas stand on an account a mail created under a goal's name: the
   * same goal, whose name nobody has confirmed. Not added, and the condition asks.
   */
  held: (CertRowRef & { accountId: number })[];
  /** DB flows on the cert accounts that no certificado row matches (manual edits, older certs) — never modified. */
  dbOnly: (CertRowRef & { kind: string })[];
  fundUnitRows: number;
  /** The goals an automatic run wrote nothing on though something of theirs is missing, and why. */
  waiting: ({ importNote: string } & FintualCertWait)[];
};

/** Why nothing of a goal was written, and which of three it is: its ledgers differ, the certificado starts late, or it prices another serie. */
export type FintualCertWait = { why: string; what: "differs" | "partial" | "another_serie" };

/** What an automatic run holds each goal's ledger to. */
export type FintualCertAutomatic = {
  /** By goal id: the last day the certificado covers and the cuotas it prints as held then. */
  closing: ReadonlyMap<string, { lastDay: string; units: number }>;
  /** By goal id: why the certificado's rows are not of the serie the goal is valued by. */
  otherSerie: ReadonlyMap<string, string>;
};

/** An automatic run goes by the investment's id alone: a likeness of names is a person's to judge. */
const goalKeyById: GoalToImportNote = (goalId) => fintualGoalById(goalId)?.importKey ?? null;

/** Why an automatic run may not write on a goal: its ledger would not be the certificado's afterwards. Null when it would. */
function doesNotClose(rows: readonly CertPlanRow[], hits: ReadonlyMap<CertPlanRow, CertRowOnFile>, unmatched: readonly ExistingFlow[], differs: number, closing: { lastDay: string; units: number }): FintualCertWait | null {
  const differ = (why: string): FintualCertWait => ({ why, what: "differs" });
  const total = rows.reduce((sum, r) => sum + r.cuotasNet, 0);
  if (Math.abs(total - closing.units) > CUOTAS_TOLERANCE * (rows.length + 1)) return { why: `its rows add up to ${total.toFixed(4)} cuotas and it prints ${closing.units.toFixed(4)}, so it lacks movements`, what: "partial" };
  if (differs > 0) return differ(`${differs} movement(s) on file state other cuotas than the certificado`);
  // A flow of the last days may settle after the certificado was made.
  const extra = unmatched.filter((f) => f.ymd <= closing.lastDay && dayDistance(f.ymd, closing.lastDay) > CERT_MATCH_WINDOW_DAYS);
  if (extra.length > 0) return differ(`${extra.length} movement(s) on file, the first of ${extra.map((f) => f.ymd).sort()[0]}, are not in the certificado`);
  // Two goals' ends in one row: which end the cuotas are is not the certificado's to say.
  if ([...hits.values()].flat().some((f) => f.units == null && f.otherAccountId != null && fintualGoals().some((g) => accountIdOfGoal(g.importKey) === f.otherAccountId))) {
    return differ("a movement between two goals on file states no cuotas");
  }
  return null;
}

function accountIdOfGoal(importKey: string): number | null {
  return (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as { id: number } | undefined)?.id ?? null;
}

/**
 * Reconcile the v2 Fintual cert accounts against the certificado's transactions.
 *
 * It only adds: a movement on file is never deleted, and nothing it states is changed. A certificado row
 * counts as present when any flow of the account is it ({@link matchCertRowsToFlows}): a row of this
 * import, a plain single-leg row, or a transfer leg (dated the day the pesos left the bank, where the
 * certificado has the settlement day). A present flow that states no cuotas, or no kind where the medio
 * states one, is given the certificado's. A row no flow covers is added. Cuotas that differ and flows
 * the certificado lacks are reported. A report-only run is the ingest receiver's dry run (rolled back).
 *
 * `automatic`: a run with nobody watching. It writes only on goals declared from documents, never on one
 * whose ledger was on file before the goals were (`import:fintual|cert|key=`), which a person curated, and only
 * when the goal's ledger then closes on the cuotas the certificado prints ({@link doesNotClose}).
 */
export function importFintualCertificado(
  transactions: FundAccountTransactionsPayload["transactions"],
  opts?: { maxMonth?: string; automatic?: FintualCertAutomatic }
): FintualCertImportResult {
  const maxMonth = opts?.maxMonth ?? chileCalendarTodayYmd().slice(0, 7);
  const automatic = opts?.automatic;
  const matchGoal = automatic ? goalKeyById : matchFintualCertificadoInvestment;
  const scan = aggregateFintualCertificado(transactions, maxMonth, matchGoal);
  const rows = certPlanRows(scan, matchGoal);
  const mayWrite = (importNote: string) => !automatic || isDocumentGoal(fintualGoalByImportKey(importNote)!);

  return db.transaction((): FintualCertImportResult => {
    const accountIdByNote = automatic
      ? Object.fromEntries(fintualGoals().flatMap((g) => (accountIdOfGoal(g.importKey) != null ? [[g.importKey, accountIdOfGoal(g.importKey)!]] : [])))
      : ensureAllFintualCertV2Accounts();
    // A row that carries a tracked goal's own id states a name of it.
    for (const [id, name] of new Map(transactions.map((t) => [t.investment.id, t.investment.name]))) {
      const key = matchGoal(id, name);
      if (key != null) learnFintualGoalName(id, name, "certificado");
    }
    const noteByAccount = new Map(Object.entries(accountIdByNote).map(([note, id]) => [id, note]));
    const accountOf = (r: CertPlanRow) => accountIdByNote[r.importNote] ?? null;

    const flows = loadExistingFlows(Object.values(accountIdByNote));
    const hits = matchCertRowsToFlows(rows, flows, accountOf);
    const used = new Set([...hits.values()].flat());
    const res: FintualCertImportResult = { accountsEnsured: noteByAccount.size, matched: hits.size, missing: [], filled: [], differs: [], held: [], dbOnly: [], fundUnitRows: 0, waiting: [] };

    // A goal its mails booked under a name nobody has tied to this goal: its rows are the same money.
    const byName = fintualGoalsKnownByNameOnly();
    const namedFlows = new Set(loadExistingFlows(byName.map((a) => a.id)));
    const toAdd = new Set<CertPlanRow>();
    for (const row of rows) {
      const ref = { importNote: row.importNote, ymd: row.ymd, amountClp: row.amountClp };
      const hit = hits.get(row);
      if (hit != null) {
        const units = cuotasOf(hit);
        if (units != null && row.cuotasNet !== 0 && !sameCuotas(units, row.cuotasNet)) res.differs.push({ ...ref, onFile: units, stated: Math.abs(row.cuotasNet) });
        continue;
      }
      if (accountOf(row) == null) continue;
      const named = [...namedFlows].find((f) => f.signedClp === row.amountClp && f.units != null && sameCuotas(f.units, row.cuotasNet) && dayDistance(f.ymd, row.ymd) <= CERT_MATCH_WINDOW_DAYS);
      if (!named) {
        res.missing.push(ref);
        toAdd.add(row);
        continue;
      }
      namedFlows.delete(named);
      res.held.push({ ...ref, accountId: named.accountId });
      if (mayWrite(row.importNote)) raiseFintualGoalNameUnconfirmed(byName.find((a) => a.id === named.accountId)!.name, [fintualGoalByImportKey(row.importNote)!]);
    }

    const holds = new Set<string>();
    if (automatic) {
      for (const note of new Set(rows.map((r) => r.importNote))) {
        const own = rows.filter((r) => r.importNote === note);
        const goalId = fintualGoalByImportKey(note)!.goalId;
        if (!mayWrite(note)) {
          holds.add(note);
          const n = res.missing.filter((m) => m.importNote === note).length;
          if (n > 0) res.waiting.push({ importNote: note, why: `${n} of its movements are not on file, and a run does not write on a ledger a person keeps`, what: "differs" });
          continue;
        }
        const closing = automatic.closing.get(goalId);
        const held = res.held.filter((h) => h.importNote === note).length;
        const other = automatic.otherSerie.get(goalId);
        const wait: FintualCertWait | null =
          other != null
            ? { why: other, what: "another_serie" }
            : closing == null
            ? { why: "the certificado prints no closing balance for it", what: "differs" }
            : held > 0
              ? { why: `${held} of its movements stand on an account under a name nobody confirmed`, what: "differs" }
              : doesNotClose(own, new Map([...hits].filter(([r]) => r.importNote === note)), flows.filter((f) => f.accountId === accountIdByNote[note] && !used.has(f)), res.differs.filter((d) => d.importNote === note).length, closing);
        if (wait == null) continue;
        holds.add(note);
        res.waiting.push({ importNote: note, ...wait });
      }
      res.missing = res.missing.filter((m) => !holds.has(m.importNote));
    }

    for (const row of rows) {
      const accountId = accountOf(row);
      if (accountId == null || holds.has(row.importNote)) continue;
      // The parts of a row state their cuotas already.
      const [hit] = hits.get(row) ?? [];
      if (hit != null) {
        if (hit.units == null && row.cuotasNet !== 0) {
          setMovementUnits(hit.movementId, hit.kind === "transfer" ? Math.abs(row.cuotasNet) : row.cuotasNet);
          res.filled.push({ importNote: row.importNote, ymd: row.ymd, amountClp: row.amountClp });
        }
        // Only the goal's own row can be a bonus: a transfer says where its pesos came from.
        if (row.flowKind != null && hit.flowKind == null && hit.kind !== "transfer") restateMovementKind(hit.movementId, row.flowKind);
        continue;
      }
      if (!toAdd.has(row)) continue;
      insertMovement({
        accountId,
        amount: row.amountClp,
        currency: HOME_CURRENCY,
        occurredOn: row.ymd,
        note: row.note,
        unitsDelta: row.cuotasNet !== 0 ? row.cuotasNet : null,
        flowKind: row.flowKind,
        evidence: automatic ? certificadoRowEvidence(row.goalId, row.ymd) : { kind: "broker_document", documentKey: null, generatedNote: true },
      });
    }

    res.dbOnly = flows.filter((f) => !used.has(f)).map((f) => ({ importNote: noteByAccount.get(f.accountId) ?? String(f.accountId), ymd: f.ymd, amountClp: f.signedClp, kind: f.kind }));
    // Valor-cuota hints are additive/idempotent. An automatic run brings the official prices of every day instead.
    if (!automatic) res.fundUnitRows = backfillFintualCertValorCuotaFromScan(scan, matchFintualCertificadoInvestment, false);
    return res;
  })();
}
