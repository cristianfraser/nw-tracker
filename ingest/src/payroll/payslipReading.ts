/**
 * A payslip PDF read by `python/read-payslip.py`: by its own layout's reader when it has one, and by where its words are
 * printed (`payslip_columns.py`) in any case, which also says whose it is.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { z } from "zod";
import { parsedPayrollRowSchema } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { ingestPython, pythonDir } from "../pythonEnv.js";

const pesos = z.number().int();

const columnReadingSchema = z.object({
  kind: z.enum(["salary", "severance"]),
  is_payslip: z.boolean(),
  period_month: z.string().nullable(),
  employer_name: z.string().nullable(),
  employer_rut: z.string().nullable(),
  worker_rut: z.string().nullable(),
  pension_fund: z.string().nullable(),
  health_provider: z.string().nullable(),
  taxable_base: pesos.nullable(),
  total_not_taxable: pesos.nullable(),
  total_earnings: pesos.nullable(),
  total_deductions: pesos.nullable(),
  net_pay: pesos.nullable(),
  uf: z.number().nullable(),
  utm: z.number().nullable(),
  lines: z.array(
    z.object({
      side: z.enum(["haber", "descuento"]),
      section: z.enum(["imponible", "no_imponible", "legal", "other"]).nullable(),
      label: z.string(),
      amount: pesos,
    })
  ),
  not_counted: z.array(z.object({ label: z.string(), amount: pesos, why: z.enum(["employer", "information"]) })),
  unread_amounts: z.array(z.string()),
  problems: z.array(z.enum(["no_text", "no_lines", "sums", "ambiguous", "unread_amount", "mixed_numbers", "no_net", "several_nets", "several_payslips"])),
  disagreements: z.array(z.string()),
});
export type ColumnReading = z.infer<typeof columnReadingSchema>;

const readingsSchema = z.object({
  readings: z.array(
    z.union([
      z.object({ error: z.string() }),
      z.object({
        /** The reader's version, kept with what it read. */
        version: z.string(),
        columns: columnReadingSchema,
        /** The row of the layout's own reader, or null when the layout has none (or it failed). */
        known: parsedPayrollRowSchema.nullable(),
      }),
    ])
  ),
});
export type PayslipReading = Exclude<z.infer<typeof readingsSchema>["readings"][number], { error: string }>;

/** Within the server's wait for an upload's answer. */
const TIMEOUT_MS = 60_000;

/**
 * One reading per file, in order; `{ error }` for one that opens in no reader or keeps it busy past `timeoutMs`: a PDF
 * can be made to, and it holds back only itself.
 */
export function readPayslipPdfs(files: readonly string[], timeoutMs = TIMEOUT_MS): (PayslipReading | { error: string })[] {
  if (files.length === 0) return [];
  const r = spawnSync(ingestPython(), [path.join(pythonDir(), "read-payslip.py"), ...files], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: Math.ceil(timeoutMs * (1 + (files.length - 1) / 30)) });
  const stopped = r.signal !== null;
  if (stopped && files.length > 1) return files.flatMap((f) => readPayslipPdfs([f], timeoutMs));
  if (stopped) return [{ error: `stopped by ${r.signal}: it took longer than ${timeoutMs / 1_000} s to read, or more memory than there is` }];
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`read-payslip.py exited ${r.status}: ${r.stderr.trim().split("\n").at(-1) ?? ""}`);
  const { readings } = parseJsonWith(readingsSchema, r.stdout, "payslip readings");
  if (readings.length !== files.length) throw new Error(`read-payslip.py answered ${readings.length} of ${files.length} files`);
  return readings;
}
