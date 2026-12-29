/**
 * `employment.payslips` → `payroll_work_earnings`, each payslip paired with the checking deposit
 * that paid it.
 *
 * Two jurisdictions, one table. A Chilean liquidación (`cl`) fills the printed peso columns; a US
 * W-2 pay stub (`us`) stores its dollars in `liquido` (net pay) and its lines, its pay date, pay
 * frequency and W-4 filing status, its EIN in `employer_rut`, and leaves the Chilean `*_clp`
 * columns null. The contract has already checked each payslip's sums (lines = totals, earnings −
 * deductions = net); the line kinds are decided here by the jurisdiction's rules.
 *
 * A payslip is keyed by its document (`source_pdf`): a re-import updates the printed fields and
 * keeps a hand-made pairing (`link_source = 'manual'`) and the earning type set with it. Pairing
 * (`findPayrollAutoLinkMovement`) runs over the whole set in the order sent, so a deposit already
 * taken — by hand, or by an earlier payslip of the set — is never taken twice. A payslip no
 * deposit pays (or several could) is reported; it stays stored unpaired. A payslip's final row
 * (printed fields and pairing) and its printed lines (`payslip_lines`, replaced as a whole) are
 * compared with what is stored and written only when they differ: a re-import of an unchanged
 * set writes nothing (every write is a change-log row that drops caches).
 */
import type { ClPayslip, EmploymentPayslipsApplyDetails, EmploymentPayslipsPayload, Payslip, PayslipProblem, UsPayslip } from "nw-tracker-contracts";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { minorAmountSql } from "./moneySql.js";
import { PAYSLIP_LINES_SQL } from "./payslipLines.js";
import { payslipLineKind, UnknownPayslipLineError, type ClPayslipLineKind, type PayslipLineKind, type PayslipLineSide } from "./payslipLineKinds.js";
import { payslipDoubts } from "./payslipDoubts.js";
import { loadPayrollParameters } from "./payrollParametersApply.js";
import { findPayrollAutoLinkMovement, findUsPayrollAutoLinkMovement, listPayrollLinkCandidates } from "./payrollWorkEarningsLinking.js";

const UPSERT_SQL = `
INSERT INTO payroll_work_earnings (
  period_month, employer_name, employer_rut, pay_period_label, earning_type,
  base_salary_clp, colacion_clp, movilizacion_clp, gratificacion_clp,
  total_imponible_clp, total_no_imponible_clp, total_haberes_clp,
  desc_afp_clp, desc_health_clp, desc_tax_clp, desc_cesantia_clp, desc_apv_clp, desc_other_clp,
  total_descuentos_clp, liquido_minor, liquido_currency,
  uf_mes, utm_mes, tope_previsional_uf, tope_cesantia_uf,
  source_pdf, parse_version, movement_id, link_source, pension_fund,
  jurisdiction, pay_period, pay_date, w4_filing_status, entry, computed_totals, health_provider
) VALUES (
  @period_month, @employer_name, @employer_rut, @pay_period_label, @earning_type,
  @base_salary_clp, @colacion_clp, @movilizacion_clp, @gratificacion_clp,
  @total_imponible_clp, @total_no_imponible_clp, @total_haberes_clp,
  @desc_afp_clp, @desc_health_clp, @desc_tax_clp, @desc_cesantia_clp, @desc_apv_clp, @desc_other_clp,
  @total_descuentos_clp, @liquido_minor, @liquido_currency,
  @uf_mes, @utm_mes, @tope_previsional_uf, @tope_cesantia_uf,
  @source_pdf, @parse_version, @movement_id, @link_source, @pension_fund,
  @jurisdiction, @pay_period, @pay_date, @w4_filing_status, @entry, @computed_totals, @health_provider
)
ON CONFLICT(source_pdf) DO UPDATE SET
  period_month = excluded.period_month,
  employer_name = excluded.employer_name,
  employer_rut = excluded.employer_rut,
  pay_period_label = excluded.pay_period_label,
  earning_type = CASE
    WHEN payroll_work_earnings.link_source = 'manual' THEN payroll_work_earnings.earning_type
    ELSE excluded.earning_type
  END,
  base_salary_clp = excluded.base_salary_clp,
  colacion_clp = excluded.colacion_clp,
  movilizacion_clp = excluded.movilizacion_clp,
  gratificacion_clp = excluded.gratificacion_clp,
  total_imponible_clp = excluded.total_imponible_clp,
  total_no_imponible_clp = excluded.total_no_imponible_clp,
  total_haberes_clp = excluded.total_haberes_clp,
  desc_afp_clp = excluded.desc_afp_clp,
  desc_health_clp = excluded.desc_health_clp,
  desc_tax_clp = excluded.desc_tax_clp,
  desc_cesantia_clp = excluded.desc_cesantia_clp,
  desc_apv_clp = excluded.desc_apv_clp,
  desc_other_clp = excluded.desc_other_clp,
  total_descuentos_clp = excluded.total_descuentos_clp,
  liquido_minor = excluded.liquido_minor,
  liquido_currency = excluded.liquido_currency,
  uf_mes = excluded.uf_mes,
  utm_mes = excluded.utm_mes,
  tope_previsional_uf = excluded.tope_previsional_uf,
  tope_cesantia_uf = excluded.tope_cesantia_uf,
  parse_version = excluded.parse_version,
  pension_fund = excluded.pension_fund,
  pay_period = excluded.pay_period,
  pay_date = excluded.pay_date,
  w4_filing_status = excluded.w4_filing_status,
  entry = excluded.entry,
  computed_totals = excluded.computed_totals,
  health_provider = excluded.health_provider,
  imported_at = datetime('now'),
  movement_id = CASE
    WHEN payroll_work_earnings.link_source = 'manual' AND payroll_work_earnings.movement_id IS NOT NULL
      THEN payroll_work_earnings.movement_id
    ELSE excluded.movement_id
  END,
  link_source = CASE
    WHEN payroll_work_earnings.link_source = 'manual' AND payroll_work_earnings.movement_id IS NOT NULL
      THEN payroll_work_earnings.link_source
    ELSE excluded.link_source
  END
`;

type PayslipDbRow = {
  jurisdiction: "cl" | "us";
  pay_period: "monthly" | "biweekly" | "semi_monthly";
  pay_date: string | null;
  w4_filing_status: "single" | "married_jointly" | null;
  liquido_currency: "clp" | "usd"; // convention-ok: a liquidación pays pesos, a US stub or contractor wire dollars
  period_month: string;
  employer_name: string;
  employer_rut: string | null;
  pay_period_label: string | null;
  earning_type: "salary" | "severance";
  base_salary_clp: number | null;
  colacion_clp: number | null;
  movilizacion_clp: number | null;
  gratificacion_clp: number | null;
  total_imponible_clp: number | null;
  total_no_imponible_clp: number | null;
  total_haberes_clp: number | null;
  desc_afp_clp: number | null;
  desc_health_clp: number | null;
  desc_tax_clp: number | null;
  desc_cesantia_clp: number | null;
  desc_apv_clp: number | null;
  desc_other_clp: number | null;
  total_descuentos_clp: number | null;
  liquido: number;
  uf_mes: number | null;
  utm_mes: number | null;
  tope_previsional_uf: number | null;
  tope_cesantia_uf: number | null;
  source_pdf: string;
  parse_version: string;
  pension_fund: string | null;
  entry: "read" | "confirmed" | "typed";
  computed_totals: string | null;
  health_provider: string | null;
  movement_id: number | null;
  link_source: "auto" | "manual" | null;
};

/** A Chilean payslip as the table's columns (the `liquido` column holds the net pay). */
function clPayslipRow(p: ClPayslip, parserVersion: string): PayslipDbRow {
  return {
    jurisdiction: "cl",
    pay_period: "monthly",
    pay_date: null,
    w4_filing_status: null,
    liquido_currency: "clp",
    period_month: p.period_month,
    employer_name: p.employer.name,
    employer_rut: p.employer.rut,
    pay_period_label: p.pay_period_label,
    earning_type: p.kind,
    base_salary_clp: p.earnings.base_salary,
    colacion_clp: p.earnings.meal_allowance,
    movilizacion_clp: p.earnings.transport_allowance,
    gratificacion_clp: p.earnings.bonus,
    total_imponible_clp: p.earnings.taxable_total,
    total_no_imponible_clp: p.earnings.non_taxable_total,
    total_haberes_clp: p.earnings.total,
    desc_afp_clp: p.deductions.pension,
    desc_health_clp: p.deductions.health,
    desc_tax_clp: p.deductions.income_tax,
    desc_cesantia_clp: p.deductions.unemployment_insurance,
    desc_apv_clp: p.deductions.voluntary_pension,
    desc_other_clp: p.deductions.other,
    total_descuentos_clp: p.deductions.total,
    liquido: p.net_pay,
    uf_mes: p.indices.uf,
    utm_mes: p.indices.utm,
    tope_previsional_uf: p.indices.pension_cap_uf,
    tope_cesantia_uf: p.indices.unemployment_cap_uf,
    source_pdf: p.document,
    parse_version: parserVersion,
    pension_fund: p.pension_fund ?? null,
    entry: p.entry ?? "read",
    computed_totals: p.computed_totals?.length ? [...p.computed_totals].sort().join(",") : null,
    health_provider: p.health_provider ?? null,
    movement_id: null,
    link_source: null,
  };
}

/** A US pay stub as the table's columns: dollars in `liquido`, the Chilean peso columns null. */
function usPayslipRow(p: UsPayslip, parserVersion: string): PayslipDbRow {
  return {
    jurisdiction: "us",
    pay_period: p.pay_period,
    pay_date: p.pay_date,
    w4_filing_status: p.w4.filing_status,
    liquido_currency: "usd",
    period_month: p.period_month,
    employer_name: p.employer.name,
    employer_rut: p.employer.ein,
    pay_period_label: `${p.period_start} – ${p.period_end}`,
    earning_type: p.kind,
    base_salary_clp: null,
    colacion_clp: null,
    movilizacion_clp: null,
    gratificacion_clp: null,
    total_imponible_clp: null,
    total_no_imponible_clp: null,
    total_haberes_clp: null,
    desc_afp_clp: null,
    desc_health_clp: null,
    desc_tax_clp: null,
    desc_cesantia_clp: null,
    desc_apv_clp: null,
    desc_other_clp: null,
    total_descuentos_clp: null,
    liquido: p.net_pay,
    uf_mes: null,
    utm_mes: null,
    tope_previsional_uf: null,
    tope_cesantia_uf: null,
    source_pdf: p.document,
    parse_version: parserVersion,
    pension_fund: null,
    entry: "read",
    computed_totals: null,
    health_provider: null,
    movement_id: null,
    link_source: null,
  };
}

function payslipRow(p: Payslip, parserVersion: string): PayslipDbRow {
  return p.jurisdiction === "us" ? usPayslipRow(p, parserVersion) : clPayslipRow(p, parserVersion);
}

type ImportedLine = { position: number; side: PayslipLineSide; section: string | null; label: string; amount: number };

/** Every line's kind: the one a person stated, else the label table's. */
const lineKindsOf = (p: Payslip): PayslipLineKind[] =>
  p.lines.map((l) => ("kind" in l && l.kind !== undefined ? l.kind : payslipLineKind(l.side, l.label, p.jurisdiction)));

function importedLines(p: Payslip): ImportedLine[] {
  return p.jurisdiction === "us"
    ? p.lines.map((l) => ({ position: l.position, side: l.side, section: null, label: l.label, amount: l.amount }))
    : p.lines.map(({ position, side, section, label, amount }) => ({ position, side, section, label, amount }));
}

/** Columns a re-import overwrites (compared in a dry run). */
const COMPARED = [
  "period_month",
  "employer_name",
  "employer_rut",
  "pay_period_label",
  "base_salary_clp",
  "colacion_clp",
  "movilizacion_clp",
  "gratificacion_clp",
  "total_imponible_clp",
  "total_no_imponible_clp",
  "total_haberes_clp",
  "desc_afp_clp",
  "desc_health_clp",
  "desc_tax_clp",
  "desc_cesantia_clp",
  "desc_apv_clp",
  "desc_other_clp",
  "total_descuentos_clp",
  "liquido",
  "uf_mes",
  "utm_mes",
  "tope_previsional_uf",
  "tope_cesantia_uf",
  "pension_fund",
  "liquido_currency",
  "pay_period",
  "pay_date",
  "w4_filing_status",
  "entry",
  "computed_totals",
  "health_provider",
] as const;

/** Columns whose stored value decides whether the final row is written (the compared fields plus the kept or paired ones). */
const WRITE_COMPARED = [...COMPARED, "earning_type", "parse_version", "movement_id", "link_source"] as const;

type StoredLine = ImportedLine & { kind: string | null };

function lineKey(l: StoredLine): string {
  return `${l.position}|${l.side}|${l.section ?? ""}|${l.label}|${l.amount}|${l.kind ?? ""}`;
}

const isOnFile = (document: string): boolean => db.prepare(`SELECT 1 FROM payroll_work_earnings WHERE source_pdf = ?`).get(document) !== undefined;

/** The doubts of a payslip nobody has looked at. */
function unseenDoubts(p: Payslip, kinds: readonly PayslipLineKind[]): PayslipProblem[] {
  if (p.jurisdiction !== "cl" || !p.first_reading || isOnFile(p.document)) return [];
  const taxable_base = p.computed_totals?.includes("taxable_base") ? null : p.earnings.taxable_total;
  return payslipDoubts({ ...p, taxable_base, lines: p.lines.map((l, i) => ({ ...l, kind: kinds[i] as ClPayslipLineKind })) });
}

const PAYSLIP_KEY_SQL = `SELECT source_pdf FROM payroll_work_earnings
  WHERE source_pdf <> ? AND jurisdiction = 'cl' AND origin = 'document' AND period_month = ? AND earning_type = ?
    AND COALESCE(employer_rut, employer_name) = ? AND liquido_minor = ? AND liquido_currency = 'clp' AND total_haberes_clp IS ?`;

/** Why a Chilean payslip cannot be stored as sent, or null: what its readers would stop at, or the same payslip under another name. */
function clPayslipFault(p: ClPayslip, kinds: readonly PayslipLineKind[], parameters: ReturnType<typeof loadPayrollParameters>): string | null {
  if (kinds.includes("pension")) {
    if (p.earnings.taxable_total == null) return "it has an AFP line and no taxable base to split it with";
    if (p.kind === "salary") {
      if (!p.pension_fund) return "it has an AFP line and names no AFP";
      const month = parameters.get(p.period_month);
      if (month && month.afp_worker_rates[p.pension_fund] == null) return `AFP ${p.pension_fund} took no contributions in ${p.period_month}`;
    }
  }
  const same = !isOnFile(p.document) ? (db.prepare(PAYSLIP_KEY_SQL).get(p.document, p.period_month, p.kind, p.employer.rut ?? p.employer.name, toMinorIn(p.net_pay, "clp"), p.earnings.total) as { source_pdf: string } | undefined) : undefined;
  return same ? `the same payslip is on file as ${same.source_pdf}` : null;
}

export function applyEmploymentPayslips(payload: EmploymentPayslipsPayload): EmploymentPayslipsApplyDetails {
  const selectStored = db.prepare(`SELECT p.*, ${minorAmountSql("p.liquido_minor", "p.liquido_currency")} AS liquido FROM payroll_work_earnings p WHERE p.source_pdf = ?`);
  const upsert = db.prepare(UPSERT_SQL);
  const selectLines = db.prepare(
    `SELECT position, side, section, label, amount, kind FROM ${PAYSLIP_LINES_SQL} WHERE payslip_id = ? ORDER BY position`
  );
  const deleteLines = db.prepare(`DELETE FROM payslip_lines WHERE payslip_id = ?`);
  const insertLine = db.prepare(
    `INSERT INTO payslip_lines (payslip_id, position, side, section, label, amount_minor, kind) VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  // Every line's kind is decided before anything is written: an unknown label refuses its payslip, whole, and no other.
  const kinds = new Map<string, PayslipLineKind[]>();
  const refused: EmploymentPayslipsApplyDetails["refused"] = [];
  const parameters = loadPayrollParameters();
  for (const p of payload.payslips) {
    try {
      const lineKinds = lineKindsOf(p);
      const fault = p.jurisdiction === "cl" ? clPayslipFault(p, lineKinds, parameters) : null;
      const doubts = fault ? [] : unseenDoubts(p, lineKinds);
      if (fault) refused.push({ document: p.document, reason: fault });
      else if (doubts.length > 0) refused.push({ document: p.document, reason: `${doubts.map((d) => d.code).join(", ")}: not what the month's legal figures give for its pay`, doubts });
      else kinds.set(p.document, lineKinds);
    } catch (err) {
      if (!(err instanceof UnknownPayslipLineError)) throw err;
      refused.push({ document: p.document, reason: err.message });
    }
  }
  const payslips = payload.payslips.filter((p) => kinds.has(p.document));

  // What a re-import changes, field by field (a dry run prints it; the writes follow).
  const changes: string[] = [];
  for (const p of payslips) {
    const stored = selectStored.get(p.document) as Record<string, unknown> | undefined;
    if (!stored) {
      changes.push(`new ${p.document}`);
      continue;
    }
    if (stored.jurisdiction !== p.jurisdiction) {
      throw new Error(`payslips: ${p.document} is stored as a ${String(stored.jurisdiction)} payslip, sent as ${p.jurisdiction}`);
    }
    const next = payslipRow(p, payload.parser_version);
    const diff = COMPARED.filter((f) => stored[f] !== (next[f] ?? null)).map(
      (f) => `${f} ${String(stored[f])} → ${String(next[f] ?? null)}`
    );
    if (diff.length > 0) changes.push(`change ${p.document}: ${diff.join("; ")}`);
    const storedLines = (selectLines.all(stored.id) as StoredLine[]).map(lineKey).join("\n");
    const nextKinds = kinds.get(p.document)!;
    if (storedLines !== importedLines(p).map((l, i) => lineKey({ ...l, kind: nextKinds[i]! })).join("\n")) {
      changes.push(`lines ${p.document}: ${storedLines === "" ? "none stored" : "differ"} → ${p.lines.length} line(s)`);
    }
  }

  const candidates = listPayrollLinkCandidates();
  // Held: a deposit paired by hand, and one of a payslip this request does not book (one no longer read, or refused).
  const paired = db
    .prepare(`SELECT source_pdf, movement_id, link_source FROM payroll_work_earnings WHERE movement_id IS NOT NULL`)
    .all() as { source_pdf: string; movement_id: number; link_source: string | null }[];
  const taken = new Set(paired.filter((r) => r.link_source === "manual" || !kinds.has(r.source_pdf)).map((r) => r.movement_id));
  const details: EmploymentPayslipsApplyDetails = {
    payslips: payslips.length,
    linked: 0,
    links: [],
    unmatched: [],
    ambiguous: [],
    refused,
    changes,
  };

  db.transaction(() => {
    for (const p of payslips) {
      const before = selectStored.get(p.document) as Record<string, unknown> | undefined;
      const beforeManual = before?.link_source === "manual";
      const beforeMovement = (before?.movement_id as number | null | undefined) ?? null;
      // The pairing is decided first, so the row is written once, final.
      let movementId: number | null = null;
      // A hand-made pairing holds its deposit; one marked by hand with no deposit is paired
      // automatically (the upsert keeps only a hand-made pairing that names a movement).
      let linkSource: "auto" | "manual" | null = beforeManual ? "manual" : null;
      if (beforeManual && beforeMovement != null) {
        movementId = beforeMovement;
        taken.add(beforeMovement);
        details.linked += 1;
      } else {
        const link =
          p.jurisdiction === "us"
            ? findUsPayrollAutoLinkMovement(p.net_pay, p.pay_date, candidates, taken)
            : findPayrollAutoLinkMovement(p.net_pay, p.period_month, p.employer.name, candidates, taken);
        if (link.kind === "linked") {
          movementId = link.movement_id;
          linkSource = "auto";
          taken.add(link.movement_id);
          details.linked += 1;
          details.links.push({ document: p.document, movement_id: link.movement_id });
        } else if (link.kind === "ambiguous") {
          details.ambiguous.push({ document: p.document, movement_ids: link.movement_ids });
        } else {
          details.unmatched.push({ document: p.document, net_pay: p.net_pay, period_month: p.period_month });
        }
      }
      const next: PayslipDbRow = {
        ...payslipRow(p, payload.parser_version),
        movement_id: movementId,
        link_source: linkSource,
      };
      // A hand-set earning type stays with the hand-made pairing.
      if (beforeManual) next.earning_type = before!.earning_type as PayslipDbRow["earning_type"];
      // Its lines are counted in its currency (`payslipLines.ts`): a payslip on file keeps it.
      if (before && before.liquido_currency !== next.liquido_currency) {
        throw new Error(`payslips: ${p.document} is stored in ${String(before.liquido_currency)}, sent in ${next.liquido_currency}`);
      }
      if (!before || WRITE_COMPARED.some((f) => before[f] !== (next[f] ?? null))) {
        upsert.run({ ...next, liquido_minor: toMinorIn(next.liquido, next.liquido_currency) });
      }
      const id = (before?.id ?? (selectStored.get(p.document) as { id: number } | undefined)?.id) as number | undefined;
      if (id === undefined) throw new Error(`payslips: ${p.document} not stored after the upsert`);
      const lineKinds = kinds.get(p.document)!;
      const nextLines = importedLines(p);
      const storedLines = before ? (selectLines.all(id) as StoredLine[]).map(lineKey).join("\n") : "";
      if (!before || storedLines !== nextLines.map((l, i) => lineKey({ ...l, kind: lineKinds[i]! })).join("\n")) {
        deleteLines.run(id);
        nextLines.forEach((l, i) => insertLine.run(id, l.position, l.side, l.section, l.label, toMinorIn(l.amount, next.liquido_currency), lineKinds[i]));
      }
    }
  })();
  return details;
}

/** Newest Chilean salary payslip's period (YYYY-MM) — the month whose AFC contribution is next expected. */
export function latestSalaryPayslipPeriod(): string | null {
  const row = db
    .prepare(`SELECT MAX(period_month) AS period FROM payroll_work_earnings WHERE earning_type = 'salary' AND jurisdiction = 'cl'`)
    .get() as
    | { period: string | null }
    | undefined;
  return row?.period ?? null;
}

/** The newest stored Chilean payslip (latest period; a period's severance and salary count as one),
 * and whether every payslip of that period has a deposit paired — what the nightly Buk fetch
 * schedule reads. */
export function latestPayslip(): { period: string; paired: boolean } | null {
  const row = db
    .prepare(
      `SELECT period_month AS period, MIN(movement_id IS NOT NULL) AS paired
         FROM payroll_work_earnings
        WHERE jurisdiction = 'cl'
        GROUP BY period_month
        ORDER BY period_month DESC
        LIMIT 1`
    )
    .get() as { period: string; paired: number } | undefined;
  return row ? { period: row.period, paired: row.paired === 1 } : null;
}
