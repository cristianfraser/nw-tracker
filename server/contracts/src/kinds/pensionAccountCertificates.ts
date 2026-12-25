import { z } from "zod";
import { hasAtMostCents, yearMonthSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/** `YYYY-MM`: the month a contribution is FOR (período de cotización), not when it was paid. */
const rutSchema = z.string().regex(/^\d{1,3}(?:\.\d{3})*-[\dK]$/);
/** Cuotas print with two decimals. */
const cuotasSchema = z
  .number()
  .nonnegative()
  .refine(hasAtMostCents, { message: "cuotas print with two decimals" });

/** The certificate's own header: who issued it, when, and the períodos it covers. */
const certificateHeaderSchema = z
  .object({
    folio: z.string().min(1).max(64),
    issued_on: z.iso.date(),
    from_period: yearMonthSchema,
    to_period: yearMonthSchema,
  })
  .strict();

/** One contribution as the contributions certificate prints it, with the day the fund received it. */
export const pensionContributionSchema = z
  .object({
    period: yearMonthSchema,
    description: z.string().min(1).max(120),
    /** Fecha caja: the day the payment reached the fund. */
    paid_on: z.iso.date(),
    pesos: z.number().int().nonnegative(),
    cuotas: cuotasSchema,
    valor_cuota: z.number().positive(),
    payer_rut: rutSchema,
    fund: z.string().regex(/^[A-E]$/),
  })
  .strict();

export type PensionContribution = z.infer<typeof pensionContributionSchema>;

/**
 * One movement of the movements certificate: every credit and debit of the account in cuotas,
 * dated only by its período. `code` is the fund manager's movement code (110101 a contribution,
 * 111138 a contribution paid by the unemployment insurance, 120506 a commission…).
 */
export const pensionMovementSchema = z
  .object({
    period: yearMonthSchema,
    direction: z.enum(["credit", "debit"]),
    code: z.string().regex(/^\d{6}$/),
    description: z.string().min(1).max(120),
    pesos: z.number().int().nonnegative(),
    cuotas: cuotasSchema,
    valor_cuota: z.number().positive(),
    /** Null on a row with no employer (a withdrawal). */
    employer_rut: rutSchema.nullable(),
    fund: z.string().regex(/^[A-E]$/),
  })
  .strict();

export type PensionMovement = z.infer<typeof pensionMovementSchema>;

/** A row of the site's recent-movements list, as listed (dated by when it was credited). */
export const pensionRecentMovementSchema = z
  .object({
    credited_on: z.iso.date(),
    period: yearMonthSchema,
    code: z.string().regex(/^\d{6}$/),
    description: z.string().min(1).max(120),
    pesos: z.number().int().nonnegative(),
    cuotas: cuotasSchema,
  })
  .strict();

/**
 * One read of a pension account: the balance the fund manager states, its recent-movements list,
 * and the two certificates it issues on request — contributions (each with its payment day) and
 * movements (everything, in cuotas, by período). The server pairs them with the account's cuota
 * ledger and adds what the ledger lacks.
 */
export const pensionAccountCertificatesKind = defineIngestKind({
  kind: "pension_account.certificates",
  schema_version: 2,
  description: "A pension account's stated balance, recent movements and its two certificates.",
  ref: "document",
  payload: z
    .object({
      provider: z.enum(["afp_uno"]),
      /** The mandatory account (cuenta obligatoria). */
      product: z.enum(["mandatory"]),
      fund: z.string().regex(/^[A-E]$/),
      read_at: z.iso.datetime({ offset: true }),
      balance: z
        .object({ cuotas: z.number().nonnegative(), valor_cuota: z.number().positive(), pesos: z.number().int().nonnegative() })
        .strict(),
      recent_movements: z.array(pensionRecentMovementSchema),
      contributions: certificateHeaderSchema.extend({ rows: z.array(pensionContributionSchema) }).strict(),
      movements: certificateHeaderSchema.extend({ rows: z.array(pensionMovementSchema) }).strict(),
    })
    .strict(),
});

export type PensionAccountCertificatesPayload = z.infer<typeof pensionAccountCertificatesKind.payload>;

/** One ledger row the certificates call for. */
export type PensionExpectedRow = {
  period: string;
  /** contribution | insurance_contribution | adjustment */
  kind: string;
  occurred_on: string | null;
  pesos: number;
  cuotas: number;
  /** present: the ledger has it · new: missing (written when applying) · pending: its day is not known yet · conflict */
  state: "present" | "new" | "pending" | "conflict";
  movement_id: number | null;
  detail: string | null;
};

/** `details` of an applied `pension_account.certificates`. */
export type PensionAccountCertificatesApplyDetails = {
  applied: boolean;
  account_id: number;
  rows: PensionExpectedRow[];
  /** What the account held before its first certificate, as one row; null when nothing. */
  opening: { occurred_on: string; pesos: number; cuotas: number } | null;
  /** Rows written, the opening one included. */
  inserted: number;
  /** The fund manager's balance and the ledger's, after the rows this read would write. */
  balance: { stated_cuotas: number; ledger_cuotas_after: number };
  /**
   * The website's balance in pesos against the app's value on the day the site's valor cuota
   * shows in the app: match / mismatch (to 1 peso), or waiting while the app lacks that price.
   */
  value_check: {
    status: "match" | "mismatch" | "waiting";
    site_pesos: number;
    site_valor_cuota: number;
    site_cuotas: number;
    app_day: string | null;
    app_pesos: number | null;
    diff_clp: number | null;
    detail: string | null;
  };
  /** Rows waiting on something (a valor cuota not published yet): the read is not complete. */
  pending: number;
  /** Data errors that fail the step and keep anything from being written. */
  problems: string[];
};
