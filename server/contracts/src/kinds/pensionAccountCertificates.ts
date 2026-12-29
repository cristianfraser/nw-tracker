import { z } from "zod";
import { hasAtMostCents, pensionFundCodeSchema, pensionManagerSchema, yearMonthSchema } from "../formats/index.js";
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

const movementsHeaderSchema = certificateHeaderSchema.extend({
  /** The day the member joined the pension system, as the certificate prints it: with `from_period`, whether it lists the whole life. */
  joined_system_on: z.iso.date().optional(),
});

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
    fund: pensionFundCodeSchema,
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
    fund: pensionFundCodeSchema,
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

/** What the fund manager's site states of one fund an account holds. */
export const pensionHoldingSchema = z
  .object({
    fund: pensionFundCodeSchema,
    cuotas: z.number().nonnegative(),
    valor_cuota: z.number().positive(),
    pesos: z.number().int().nonnegative(),
  })
  .strict();

export type PensionHolding = z.infer<typeof pensionHoldingSchema>;

/** Which account of which manager: the fields both kinds state the same way. */
export const pensionAccountFields = {
  /** The fund manager, as the Superintendencia names it. */
  manager: pensionManagerSchema,
  /** The mandatory account (cuenta obligatoria). */
  product: z.enum(["mandatory"]),
  read_at: z.iso.datetime({ offset: true }),
  /** One per fund the account holds; empty when the site states none. */
  holdings: z.array(pensionHoldingSchema).refine((h) => new Set(h.map((x) => x.fund)).size === h.length, { message: "a fund is stated twice" }),
  recent_movements: z.array(pensionRecentMovementSchema),
};

/**
 * One read of a pension account: the balance the fund manager states in each fund, its
 * recent-movements list, the contributions certificate (each with its payment day, every fund) and one
 * movements certificate per fund (everything, in cuotas, by período). They come together because a change of
 * fund is a debit on one fund's certificate and a credit on the other's. The server pairs them with the
 * accounts' cuota ledgers and adds what those lack.
 */
export const pensionAccountCertificatesKind = defineIngestKind({
  kind: "pension_account.certificates",
  schema_version: 3,
  description: "A pension account's stated balances, recent movements and its certificates.",
  ref: "document",
  payload: z
    .object({
      ...pensionAccountFields,
      /**
       * `certificate`: no reading of the account came with these. Certificates that start before the member joined the
       * system state the sums of their own rows as holdings; any other states none, and is taken only on an account that
       * holds rows of theirs. Absent: the manager's site states the holdings.
       */
      balance_source: z.literal("certificate").optional(),
      contributions: certificateHeaderSchema.extend({ rows: z.array(pensionContributionSchema) }).strict(),
      movements: z
        .array(movementsHeaderSchema.extend({ fund: pensionFundCodeSchema, rows: z.array(pensionMovementSchema) }).strict())
        .min(1),
    })
    .strict()
    .superRefine((p, ctx) => {
      const funds = p.movements.map((m) => m.fund);
      if (new Set(funds).size !== funds.length) ctx.addIssue({ code: "custom", message: "two movements certificates of one fund" });
      for (const h of p.holdings) {
        if (!funds.includes(h.fund)) ctx.addIssue({ code: "custom", message: `no movements certificate of fund ${h.fund}, which the account holds` });
      }
      for (const m of p.movements) {
        const other = m.rows.find((r) => r.fund !== m.fund);
        if (other) ctx.addIssue({ code: "custom", message: `fund ${m.fund}'s movements certificate has a row of fund ${other.fund}` });
      }
    }),
});

export type PensionAccountCertificatesPayload = z.infer<typeof pensionAccountCertificatesKind.payload>;

/** One ledger row the certificates call for. */
export type PensionExpectedRow = {
  period: string;
  /** contribution | insurance_contribution | adjustment | withdrawal | fund_switch | manager_transfer | manager_change */
  kind: string;
  occurred_on: string | null;
  pesos: number;
  cuotas: number;
  /**
   * present: the ledger has it · new: missing (written when applying) · pending: its day is not known yet ·
   * open: money that came from or went to another manager whose side is not found · conflict
   */
  state: "present" | "new" | "pending" | "open" | "conflict";
  movement_id: number | null;
  detail: string | null;
};

export type PensionValueCheck = {
  status: "match" | "mismatch" | "waiting";
  site_pesos: number;
  site_valor_cuota: number;
  site_cuotas: number;
  app_day: string | null;
  app_pesos: number | null;
  diff_clp: number | null;
  detail: string | null;
};

/** One fund of a read, and what its certificate did to the fund's account. */
export type PensionFundApplyDetails = {
  fund: string;
  account_id: number;
  rows: PensionExpectedRow[];
  /** What the account held before its first own row, printed by no certificate, as one row; null when nothing. */
  opening: { occurred_on: string; pesos: number; cuotas: number } | null;
  /** The opening row on file this read replaces, with what is filed on it; absent when it stays as it is. */
  opening_replaced?: { occurred_on: string; pesos: number; cuotas: number };
  /** Rows of an earlier fund manager the certificate repeats: what they left is the opening or the transfer. */
  earlier_manager_rows: number;
  /** Why the years before the opening are not in the account; absent when they are, or when nothing was asked of them. */
  history_not_whole?: string;
  /** The fund manager's balance and the ledger's, after the rows this read would write. */
  balance: { stated_cuotas: number; ledger_cuotas_after: number };
  /**
   * The website's balance in pesos against the app's value on the day the site's valor cuota
   * shows in the app: match / mismatch (to 1 peso), or waiting while the app lacks that price.
   * Null for a fund the site states nothing in.
   */
  value_check: PensionValueCheck | null;
};

/** `details` of an applied `pension_account.certificates`. */
export type PensionAccountCertificatesApplyDetails = {
  applied: boolean;
  funds: PensionFundApplyDetails[];
  /** Rows written, the opening ones included. */
  inserted: number;
  /** Rows waiting on something (a valor cuota not published yet): the read is not complete. */
  pending: number;
  /**
   * Days a fund's price series lacked and now has, and funds whose account was created: both stay when a problem keeps the
   * rows from being written. Absent in an answer stored before 2026-12-26.
   */
  price_days_added?: { fund: string; days: number; from: string; to: string }[];
  accounts_created?: string[];
  /** Data errors that fail the step and keep every row from being written. */
  problems: string[];
};
