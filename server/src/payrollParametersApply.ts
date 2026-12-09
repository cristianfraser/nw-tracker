/**
 * `payroll.parameters` → `payroll_parameters` + `payroll_afp_rates`, one row per payroll month
 * (replaced as a whole when re-sent; a changed figure is reported). Read by the payslip checks
 * (`payslipChecks.ts`).
 */
import type { PayrollParametersApplyDetails, PayrollParametersPayload } from "nw-tracker-contracts";
import { db } from "./db.js";

const FIELDS = ["uf", "utm", "pension_cap_uf", "unemployment_cap_uf", "afp_employer_rate", "afc_worker_rate", "afc_employer_rate"] as const;

export type PayrollParametersRow = Record<(typeof FIELDS)[number], number> & {
  period_month: string;
  afp_worker_rates: Record<string, number>;
  /** The month's minimum wage for dependent workers (pesos); null on a month stored before migration 399 and not read again. */
  minimum_wage: number | null;
};

export function applyPayrollParameters(payload: PayrollParametersPayload): PayrollParametersApplyDetails {
  const details: PayrollParametersApplyDetails = { months: payload.months.length, added: [], changed: [] };
  const select = db.prepare(`SELECT * FROM payroll_parameters WHERE period_month = ?`);
  const selectRates = db.prepare(`SELECT afp, worker_rate FROM payroll_afp_rates WHERE period_month = ?`);
  const upsert = db.prepare(
    `INSERT INTO payroll_parameters (period_month, uf, utm, pension_cap_uf, unemployment_cap_uf, afp_employer_rate, afc_worker_rate, afc_employer_rate, minimum_wage, document)
     VALUES (@period_month, @uf, @utm, @pension_cap_uf, @unemployment_cap_uf, @afp_employer_rate, @afc_worker_rate, @afc_employer_rate, @minimum_wage, @document)
     ON CONFLICT(period_month) DO UPDATE SET uf = excluded.uf, utm = excluded.utm, pension_cap_uf = excluded.pension_cap_uf,
       unemployment_cap_uf = excluded.unemployment_cap_uf, afp_employer_rate = excluded.afp_employer_rate,
       afc_worker_rate = excluded.afc_worker_rate, afc_employer_rate = excluded.afc_employer_rate,
       minimum_wage = COALESCE(excluded.minimum_wage, payroll_parameters.minimum_wage),
       document = excluded.document, updated_at = datetime('now')`
  );
  const deleteRate = db.prepare(`DELETE FROM payroll_afp_rates WHERE period_month = ? AND afp = ?`);
  const insertRate = db.prepare(`INSERT INTO payroll_afp_rates (period_month, afp, worker_rate) VALUES (?, ?, ?)`);
  const updateRate = db.prepare(`UPDATE payroll_afp_rates SET worker_rate = ? WHERE period_month = ? AND afp = ?`);
  // Only what differs from the stored month is written: every write is a change-log row that drops caches.
  db.transaction(() => {
    for (const m of payload.months) {
      const stored = select.get(m.period_month) as Record<string, unknown> | undefined;
      if (!stored) details.added.push(m.period_month);
      else {
        for (const f of FIELDS) if (stored[f] !== m[f]) details.changed.push(`${m.period_month}: ${f} ${stored[f]} → ${m[f]}`);
        if (m.minimum_wage != null && stored.minimum_wage !== m.minimum_wage) {
          details.changed.push(`${m.period_month}: minimum_wage ${stored.minimum_wage ?? "—"} → ${m.minimum_wage}`);
        }
      }
      const minimumWage = m.minimum_wage ?? (stored?.minimum_wage as number | null | undefined) ?? null;
      const monthChanged =
        !stored || FIELDS.some((f) => stored[f] !== m[f]) || stored.minimum_wage !== minimumWage || stored.document !== m.document;
      if (monthChanged) upsert.run({ ...m, minimum_wage: m.minimum_wage ?? null });
      const oldRates = Object.fromEntries((selectRates.all(m.period_month) as { afp: string; worker_rate: number }[]).map((r) => [r.afp, r.worker_rate]));
      for (const [afp, rate] of Object.entries(m.afp_worker_rates)) {
        if (stored && oldRates[afp] !== rate) details.changed.push(`${m.period_month}: ${afp} ${oldRates[afp] ?? "—"} → ${rate}`);
        if (!(afp in oldRates)) insertRate.run(m.period_month, afp, rate);
        else if (oldRates[afp] !== rate) updateRate.run(rate, m.period_month, afp);
      }
      for (const afp of Object.keys(oldRates)) if (!(afp in m.afp_worker_rates)) deleteRate.run(m.period_month, afp);
    }
  })();
  return details;
}

/** Every stored month's parameters, by month. */
export function loadPayrollParameters(): Map<string, PayrollParametersRow> {
  const out = new Map<string, PayrollParametersRow>();
  for (const r of db.prepare(`SELECT * FROM payroll_parameters`).all() as (Omit<PayrollParametersRow, "afp_worker_rates"> & { document: string })[]) {
    out.set(r.period_month, { ...r, afp_worker_rates: {} });
  }
  for (const r of db.prepare(`SELECT period_month, afp, worker_rate FROM payroll_afp_rates`).all() as {
    period_month: string;
    afp: string;
    worker_rate: number;
  }[]) {
    out.get(r.period_month)!.afp_worker_rates[r.afp] = r.worker_rate;
  }
  return out;
}
