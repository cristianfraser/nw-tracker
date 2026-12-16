/**
 * A payslip's printed lines as their readers see them. `payslip_lines` keeps each amount as a count
 * of coins of its payslip's currency (`amount_minor`, migration 439; a line has no currency of its
 * own, so no generated column can read it): this subquery gives every reader the lines with
 * `amount` in that currency, in the columns the table had. A payslip never changes currency while it
 * holds lines (`payslipsApply.ts`).
 */
export const PAYSLIP_LINES_SQL = `(
  SELECT l.payslip_id, l.position, l.side, l.section, l.label, l.kind,
         l.amount_minor * 1.0 / pow(10, c.minor_digits) AS amount
    FROM payslip_lines l
    JOIN payroll_work_earnings w ON w.id = l.payslip_id
    JOIN currencies c ON c.code = w.liquido_currency
)`;
