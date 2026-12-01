/**
 * The documents the bank, the card issuer and the employers would issue, rendered from the life
 * ledger in the canonical ingest shapes (`server/contracts`):
 *
 * - monthly cartolas (cuenta vista, cuenta corriente) → `bank_account.statements`;
 * - this month's «últimos movimientos» listing of the cuenta corriente → `bank_account.movements`;
 * - every closed facturación of a Chilean card, pesos and dollars → the statement parser's rows,
 *   read into canonical card statements as the parser's output is, and the open cycle as the card
 *   feed would list it; the US chapter's cards (a dollar and a euro card, cuotas in cents) →
 *   canonical statements directly, as their issuers' documents would be read;
 * - liquidaciones → `employment.payslips`, with the month's Previred parameters → `payroll.parameters`.
 */
import type {
  BankAccountMovementsPayload,
  BankAccountStatement,
  BankAccountStatementsPayload,
  EmploymentPayslipsPayload,
  PayrollParametersPayload,
  UsPayslip,
} from "nw-tracker-contracts";
import {
  CARD_PARSED_STATEMENT_COLUMNS,
  EMPTY_CARD_STATEMENT_HEADER,
  canonicalStatementsFromParsedRecords,
  cardLineKind,
  type CardCanonicalLine,
  type CardCanonicalStatement,
} from "nw-tracker-contracts";
import { ccIssuerBySlug } from "../ccIssuers.js";
import { legacyAmountColumn } from "../cards/statementStorage.js";
import { isHomeCurrency } from "../displayUnits.js";
import type { CcListingParseResult } from "../ccWebPasteParse.js";
import type { BankListingFacts } from "../movementListingFacts.js";
import { AFC_RATES_PCT, afpEmployerRatePct, AFP_NAMES, afpWorkerRatePct, pensionCapUf, unemploymentCapUf } from "../legalParameters.js";
import type { MarketReader } from "./market.js";
import { addMonths, daysInMonth, MONTH_NAMES_ES, monthOf, type CardDef, type Month, type Ymd, ymd } from "./person.js";
import { BRANCH, type BankRow, type CardStatement, type Ledger } from "./simulate.js";

/* ------------------------------ the US bank ------------------------------------ */

/** The US checking account's number (fictional), as its statements print it. */
export const DEMO_US_CHECKING_NUMBER = "4021987653";
/** The US savings account's number (fictional), declared beside the checking one. */
export const DEMO_US_SAVINGS_NUMBER = "4021987661";

/** A statement row; `transfer` when a transfer between own accounts explains it (the app holds the transfer, not the row). */
export type RenderedUsStatementRow = { date: Ymd; amount: number; note: string; listed: BankListingFacts; transfer: boolean };

/**
 * The US checking account's monthly statements, row by row, in the bank-statement identity the
 * app reads a checking account's movements by (`import:cartola|<month>|<branch>|<description>|doc|on|amt|idx`,
 * so each row is a statement row: `listCheckingMovements`). A dollar account's `amt` tag carries
 * the amount in cents (the tag is an identity, never read as money). There is no US statement
 * importer (real US ingest is out of scope), so the generator writes these rows itself — except
 * the rows a transfer explains («ONLINE TRANSFER TO / FROM SAVINGS»), which the statement prints
 * and the ledger already holds as the transfer, as the cartola import keeps a transfer leg.
 */
export function renderUsStatementRows(ledger: Ledger): RenderedUsStatementRow[] {
  const us = ledger.person.us;
  if (!us) return [];
  const rows = [...ledger.usBank].sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  const idxByMonth = new Map<string, number>();
  let doc = 1;
  return rows.map((r) => {
    const m = monthOf(r.date);
    const idx = idxByMonth.get(m) ?? 0;
    idxByMonth.set(m, idx + 1);
    const amtCents = Math.round(r.amount * 100);
    const documentNo = String(doc++).padStart(9, "0");
    const note = `import:cartola|${m}|${us.bank.branch}|${r.description}|doc:${documentNo}|on:${r.date}|amt:${amtCents}|idx:${idx}`;
    const listed: BankListingFacts = {
      bank_day: r.date,
      description: r.description.slice(0, 180).trim(),
      document_no: documentNo,
      period_month: m,
      branch: us.bank.branch,
      position: idx,
    };
    return { date: r.date, amount: r.amount, note, listed, transfer: r.transfer === true };
  });
}

function ddmmyyyy(day: Ymd): string {
  return `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
}
function usd(n: number): string {
  return n.toFixed(2).replace(".", ",");
}

/* --------------------------------- cartolas -------------------------------------- */

export type RenderedCartolas = {
  statements: BankAccountStatementsPayload[];
  /** Rows of the current (open) month, for the daily listing. */
  currentMonth: BankRow[];
};

export const DEMO_CHECKING_NUMBER = "0071234567";

/** One cartola per calendar month from the account's first row through last month. */
export function renderCartolas(ledger: Ledger): RenderedCartolas {
  const current = monthOf(ledger.today);
  const out: BankAccountStatementsPayload[] = [];
  const currentMonth: BankRow[] = [];
  for (const account of ["vista", "checking"] as const) {
    const rows = ledger.bank.filter((r) => r.account === account).sort((a, b) => a.date.localeCompare(b.date));
    if (rows.length === 0) continue;
    const statements: BankAccountStatement[] = [];
    let balance = 0;
    let doc = 1;
    for (let m = monthOf(rows[0]!.date); m < current; m = addMonths(m, 1)) {
      const mine = rows.filter((r) => monthOf(r.date) === m);
      const opening = balance;
      for (const r of mine) balance += r.amount;
      statements.push({
        document: `cartola-${account === "vista" ? "cuenta-vista" : "cuenta-corriente"}-${m}.pdf`,
        period_month: m,
        period_from: `${m}-01`,
        period_to: ymd(m, daysInMonth(m)),
        opening_balance: opening,
        closing_balance: balance,
        month_closing_balances: null,
        movements: mine.map((r) => ({
          date: r.date,
          branch: BRANCH,
          description: r.description,
          document_no: String(doc++).padStart(9, "0"),
          amount: r.amount,
        })),
        skipped_rows: [],
        notes: [],
      });
    }
    if (account === "checking") currentMonth.push(...rows.filter((r) => monthOf(r.date) === current));
    out.push({
      account: { issuer: "santander", product: account === "vista" ? "demand_deposit" : "checking" },
      force_reimport: false,
      statements,
      unreadable: [],
    });
  }
  return { statements: out, currentMonth };
}

export function renderCurrentMonthListing(rows: BankRow[]): BankAccountMovementsPayload | null {
  if (rows.length === 0) return null;
  return {
    account: { issuer: "santander", product: "checking", currency: "clp", number: DEMO_CHECKING_NUMBER },
    movements: rows.map((r, i) => ({
      date: r.date,
      description: r.description,
      currency: "clp" as const,
      amount: r.amount,
      document_no: String(900_000 + i),
      wire_reference: null,
    })),
    rejected_rows: [],
  };
}

/* ------------------------------ card statements ---------------------------------- */

type ParsedRecord = Record<string, string>;

function emptyRecord(): ParsedRecord {
  return Object.fromEntries(CARD_PARSED_STATEMENT_COLUMNS.map((c) => [c, ""]));
}

/**
 * Every closed facturación as the statement parser would print its lines, read the way the
 * parser's output is read (`canonicalStatementsFromParsedRecords`): canonical statements.
 */
export function renderCardStatements(ledger: Ledger): CardCanonicalStatement[] {
  const out: CardCanonicalStatement[] = [];
  for (const s of ledger.statements) {
    const card = ledger.person.cards.find((c) => c.key === s.card)!;
    const issuer = ccIssuerBySlug(card.issuer);
    if (!issuer) throw new Error(`demo: unknown card issuer ${card.issuer}`);
    // A card billing in pesos prints what the statement parser reads (its CSV carries pesos and
    // dollars in whole pesos and cents only); a card of another frame is read in its own currency.
    if (isHomeCurrency(issuer.statement_currencies.primary)) out.push(...canonicalStatementsFromParsedRecords(statementRecords(s, ledger.person.cards)));
    else out.push(abroadStatement(s, card));
  }
  return out;
}

/**
 * A statement of a card of the US chapter (the dollar and the euro card), as its issuer's document
 * is read: the international layout, the header's billed total (its purchases, fees and the cuotas
 * it bills), every purchase and fee, each plan's cuota line (the plan's price as its amount, the
 * cuota and the plan's total, its rate; a 00/N row before cuota 1 bills), and the previous
 * statement's payment.
 */
function abroadStatement(s: CardStatement, card: CardDef): CardCanonicalStatement {
  const document = `import:demo-statement|${card.last4}|${s.currency}|${s.close}`;
  const fees = s.lines.filter((l) => l.fee).reduce((a, l) => a + l.amount, 0);
  const coin = (n: number) => Math.round(n * 100) / 100;
  const section = "international_usd";
  let i = 0;
  const line = (day: Ymd, merchant: string, amount: number, installment: CardCanonicalLine["installment"], rawSuffix = ""): CardCanonicalLine => {
    const id = `demo|${card.last4}|${s.currency}|${s.close}|${i++}`;
    const slot = legacyAmountColumn(s.currency);
    return {
      kind: cardLineKind({
        installment_flag: installment != null,
        merchant,
        // The classifier's two slots, as `cc_line_kind_native` feeds them: a dollar line its dollars,
        // any other its amount as the peso slot (which only decides the sign and the peso rule).
        amount_clp: slot === "amount_usd" ? 0 : amount,
        amount_usd: slot === "amount_usd" ? amount : null,
        statement_currency: s.currency,
      }),
      transaction_date: day,
      posting_date: null,
      printed_transaction_date: ddmmyyyy(day),
      printed_posting_date: null,
      merchant,
      description: merchant,
      place: null,
      country: null,
      currency: s.currency,
      amount,
      origin_amount: null,
      installment,
      origin_card_last4: null,
      cuota_purchase: null,
      document: {
        line_id: id,
        dedupe_key: id,
        section,
        raw_text: `${ddmmyyyy(day)} ${merchant}${rawSuffix}`,
        duplicate_across_statements: false,
        baseline_match: null,
      },
    };
  };
  const lines: CardCanonicalLine[] = s.lines.map((l) => line(l.date, l.merchant, l.amount, null));
  for (const c of s.cuotas) {
    const p = c.plan;
    if (p.currency !== s.currency) throw new Error(`demo: a ${p.currency} plan on the ${s.currency} statement ${document}`);
    // The 00/N row prints the cuota the plan will bill (cuota 1).
    const cuota = p.cuotaAmounts[Math.max(1, c.n) - 1]!;
    lines.push(
      line(
        p.purchaseDate,
        p.merchant,
        p.principal,
        {
          number: c.n,
          count: p.cuotas,
          cuota_amount: cuota,
          total_amount: p.total,
          interest_rate_text: p.rateText,
          cuota_type: null,
          plan_id: `demo|plan|${p.id}`,
        },
        ` ${String(c.n).padStart(2, "0")}/${String(p.cuotas).padStart(2, "0")}`
      )
    );
  }
  if (s.paidPrevious > 0 && s.paidPreviousDate) {
    lines.push(line(s.paidPreviousDate, card.issuer === "lonestar" ? "AUTOPAY PAYMENT" : "PAYMENT - THANK YOU", -s.paidPrevious, null));
  }
  if (lines.length === 0) throw new Error(`demo: statement ${document} has no lines`);
  return {
    document,
    card_group: "A",
    close: ddmmyyyy(s.close),
    period_from: ddmmyyyy(s.periodFrom),
    period_to: ddmmyyyy(s.close),
    pay_by: ddmmyyyy(s.payBy),
    card_last4: card.last4,
    card_product: card.displayName,
    currency: s.currency,
    layout: section,
    header: {
      ...EMPTY_CARD_STATEMENT_HEADER,
      saldo_anterior: coin(s.saldoAnterior),
      abono: coin(-s.paidPrevious),
      // The purchases and the cuotas billed; the issuer's own charges (a yearly fee) beside them.
      compras_cargos: coin(s.facturado - fees),
      deuda_total: coin(s.saldoAnterior - s.paidPrevious + s.facturado),
      monto_facturado: coin(s.facturado),
      next_period_from: ddmmyyyy(s.close),
      next_period_to: ddmmyyyy(s.nextClose),
    },
    lines,
  };
}

function statementRecords(s: CardStatement, cards: readonly CardDef[]): ParsedRecord[] {
  const card = cards.find((c) => c.key === s.card)!;
  const clp = s.currency === "clp"; // convention-ok: the demo story's documents are in pesos and dollars
  const source = `import:demo-statement|${card.last4}|${s.currency}|${s.close}`;
  const fees = s.lines.filter((l) => l.fee).reduce((a, l) => a + l.amount, 0);
  if (fees > 0 && clp) throw new Error(`demo: a fee on the peso statement ${source}`);
  const header = (): ParsedRecord => {
    const r = emptyRecord();
    r.card_group = "A";
    r.source_pdf = source;
    r.statement_date = ddmmyyyy(s.close);
    r.period_from = ddmmyyyy(s.periodFrom);
    r.period_to = ddmmyyyy(s.close);
    r.pay_by = ddmmyyyy(s.payBy);
    r.card_last4 = card.last4;
    r.card_product = card.displayName;
    r.parser_layout = clp ? "compact" : "international_usd";
    r.currency = s.currency;
    const fmt = (n: number) => (clp ? String(Math.round(n)) : usd(n));
    r.statement_saldo_anterior = fmt(s.saldoAnterior);
    // The purchases; the issuer's own charges (a yearly fee) are billed beside them.
    r.statement_compras_cargos = fmt(s.facturado - fees);
    r.statement_monto_facturado = fmt(s.facturado);
    r.pdf_total_operaciones = clp ? fmt(s.facturado) : "";
    if (clp) {
      r.statement_deuda_total = fmt(s.facturado);
      r.statement_abono = s.paidPrevious ? fmt(s.paidPrevious) : "0";
      r.statement_monto_facturado_anterior = fmt(s.saldoAnterior);
      if (s.paidPrevious > 0 && s.paidPreviousDate) {
        r.statement_monto_pagado_anterior = fmt(s.paidPrevious);
        r.statement_monto_pagado_anterior_date = s.paidPreviousDate;
      }
    } else {
      r.statement_abono = fmt(-s.paidPrevious);
      r.statement_deuda_total = fmt(s.saldoAnterior - s.paidPrevious + s.facturado);
    }
    r.statement_next_period_from = ddmmyyyy(s.close);
    r.statement_next_period_to = ddmmyyyy(s.nextClose);
    return r;
  };
  const rows: ParsedRecord[] = [];
  let i = 0;
  const id = () => `demo|${card.last4}|${s.currency}|${s.close}|${i++}`;
  for (const l of s.lines) {
    const r = header();
    r.transaction_date = ddmmyyyy(l.date);
    r.merchant = l.merchant;
    r.description_merged = l.merchant;
    r.raw_line = `${ddmmyyyy(l.date)} ${l.merchant}`;
    r.installment_flag = "false";
    if (clp) r.amount_clp = String(Math.round(l.amount));
    else r.amount_usd = usd(l.amount);
    r.row_id = r.dedupe_key = r.canonical_row_id = id();
    rows.push(r);
  }
  for (const c of s.cuotas) {
    const r = header();
    r.transaction_date = ddmmyyyy(c.plan.purchaseDate);
    r.merchant = c.plan.merchant;
    r.description_merged = c.plan.merchant;
    r.raw_line = `${ddmmyyyy(c.plan.purchaseDate)} ${c.plan.merchant} ${String(c.n).padStart(2, "0")}/${String(c.plan.cuotas).padStart(2, "0")}`;
    r.installment_flag = "true";
    // Like every parsed installment layout: the line prints the plan's principal («Monto
    // operación») as its amount and the cuota in the cuota field (cards.md «A 00/N row stores its
    // principal»); the ledger reads a plan's principal from its printed cuota lines.
    if (c.plan.currency !== "clp" || c.n < 1) throw new Error(`demo: the peso statement ${source} prints a ${c.plan.currency} plan's ${c.n}/${c.plan.cuotas}`); // convention-ok: the parser's rows carry peso cuotas only
    r.amount_clp = String(c.plan.principal);
    r.nro_cuota_current = String(c.n);
    r.nro_cuota_total = String(c.plan.cuotas);
    r.valor_cuota_mensual_clp = String(c.plan.cuotaAmounts[c.n - 1]);
    r.monto_origen_operacion_clp = String(c.plan.principal);
    r.monto_total_a_pagar_clp = String(c.plan.total);
    r.interest_rate_text = c.plan.rateText;
    r.tipo_cuota = "CUOTA COMERCIO";
    r.row_id = r.dedupe_key = id();
    r.canonical_row_id = `demo|plan|${c.plan.id}`;
    rows.push(r);
  }
  if (!clp && s.paidPrevious > 0 && s.paidPreviousDate) {
    const r = header();
    // The US card prints its autopay; a Chilean card the dollar abono or the payment.
    const label = card.issuer === "lonestar" ? "AUTOPAY PAYMENT" : s.paidPreviousViaDivisas ? "ABONO DE DIVISAS" : "MONTO CANCELADO";
    r.transaction_date = ddmmyyyy(s.paidPreviousDate);
    r.merchant = label;
    r.description_merged = label;
    r.raw_line = `${ddmmyyyy(s.paidPreviousDate)} ${label}`;
    r.installment_flag = "false";
    r.amount_usd = usd(-s.paidPrevious);
    r.row_id = r.dedupe_key = r.canonical_row_id = id();
    rows.push(r);
  }
  if (rows.length === 0) throw new Error(`demo: statement ${source} has no lines`);
  return rows;
}

/** The open cycle (after the last close) as the card feed lists it, per card (debt-positive). */
export function renderOpenCycle(ledger: Ledger): { card: CardDef; listing: CcListingParseResult }[] {
  return ledger.openCycle
    .map((o) => {
      const card = ledger.person.cards.find((c) => c.key === o.card)!;
      const lines: CcListingParseResult["lines"] = o.lines.map((l) => ({
        transaction_date: l.date,
        merchant: l.merchant,
        currency: l.currency,
        amount: l.amount,
        raw_line: `${l.date} ${l.merchant}`,
      }));
      if (o.payment) {
        if (o.payment.clp > 0)
          lines.push({ transaction_date: o.payment.date, merchant: "PAGO", currency: "clp", amount: -o.payment.clp, raw_line: "PAGO" });
        if (o.payment.usd > 0) {
          const merchant = o.payment.usdViaDivisas ? "ABONO DE DIVISAS" : "MONTO CANCELADO";
          lines.push({ transaction_date: o.payment.date, merchant, currency: "usd", amount: -o.payment.usd, raw_line: merchant });
        }
      }
      return { card, listing: { lines, errors: [] } };
    })
    .filter((o) => o.listing.lines.length > 0);
}

/* --------------------------------- payroll --------------------------------------- */

export function renderPayslips(ledger: Ledger): EmploymentPayslipsPayload | null {
  if (ledger.payslips.length === 0 && ledger.usPayslips.length === 0) return null;
  return {
    parser_version: "demo",
    payslips: [...renderClPayslips(ledger), ...renderUsPayslips(ledger)],
  };
}

/** The US W-2 job's pay stubs as the payroll provider's PDFs state them (`jurisdiction: "us"`). */
function renderUsPayslips(ledger: Ledger): UsPayslip[] {
  return ledger.usPayslips.map((s) => ({
    jurisdiction: "us" as const,
    pay_period: s.job.payFrequency,
    document: `adp/${s.job.id}/${s.payDate}-earnings-statement.pdf`,
    period_month: monthOf(s.payDate),
    pay_date: s.payDate,
    period_start: s.periodStart,
    period_end: s.periodEnd,
    employer: { name: s.job.employer, ein: s.job.ein },
    kind: "salary" as const,
    w4: { filing_status: s.job.w4FilingStatus },
    gross_pay: s.gross,
    total_deductions: s.deductions,
    net_pay: s.net,
    lines: s.lines.map((l, i) => ({ position: i, side: l.side, label: l.label, amount: l.amount })),
  }));
}

function renderClPayslips(ledger: Ledger): EmploymentPayslipsPayload["payslips"] {
  return ledger.payslips.map((p) => {
    const sum = (side: "haber" | "descuento", section?: string) =>
      p.lines.filter((l) => l.side === side && (section == null || l.section === section)).reduce((a, l) => a + l.amount, 0);
    const by = (label: string) => p.lines.find((l) => l.label === label)?.amount ?? null;
    const haberes = sum("haber");
    const descuentos = sum("descuento");
    const [y, mo] = p.month.split("-").map(Number) as [number, number];
    return {
      jurisdiction: "cl" as const,
      pay_period: "monthly" as const,
      document: `liquidaciones/${p.job.id}/${p.month}${p.kind === "severance" ? "-finiquito" : ""}.pdf`,
      period_month: p.month,
      employer: { name: p.job.employer, rut: p.job.employerRut },
      pay_period_label: `${MONTH_NAMES_ES[mo - 1]} ${y}`,
      kind: p.kind,
      pension_fund: p.pensionFund,
      earnings: {
        base_salary: by("Sueldo base"),
        meal_allowance: by("Colación"),
        transport_allowance: by("Movilización"),
        bonus: by("Bono"),
        taxable_total: p.kind === "salary" ? sum("haber", "imponible") : null,
        non_taxable_total: sum("haber", "no_imponible"),
        total: haberes,
      },
      deductions: {
        pension: p.pension || null,
        health: p.health || null,
        income_tax: p.kind === "salary" ? p.tax : null,
        unemployment_insurance: p.afc || null,
        voluntary_pension: null,
        other: null,
        total: descuentos,
      },
      net_pay: haberes - descuentos,
      lines: p.lines.map((l, i) => ({ position: i, side: l.side, section: l.section, label: l.label, amount: l.amount })),
      indices: { uf: p.uf, utm: p.utm, pension_cap_uf: null, unemployment_cap_uf: null },
    };
  });
}

/** Previred's monthly indicators for every month a liquidación prints. */
export function renderPayrollParameters(ledger: Ledger, market: MarketReader): PayrollParametersPayload | null {
  const months = [...new Set(ledger.payslips.filter((p) => p.kind === "salary").map((p) => p.month))].sort();
  if (months.length === 0) return null;
  return {
    months: months.map((m: Month) => {
      const year = Number(m.slice(0, 4));
      return {
        period_month: m,
        document: `previred-indicadores/${m}.pdf`,
        uf: market.uf(ymd(m, daysInMonth(m))),
        utm: market.utm(m),
        pension_cap_uf: pensionCapUf(year),
        unemployment_cap_uf: unemploymentCapUf(year),
        afp_worker_rates: Object.fromEntries(AFP_NAMES.map((afp) => [afp, afpWorkerRatePct(afp, m)])),
        afp_employer_rate: afpEmployerRatePct(m),
        afc_worker_rate: AFC_RATES_PCT.worker,
        afc_employer_rate: AFC_RATES_PCT.employer,
      };
    }),
  };
}
