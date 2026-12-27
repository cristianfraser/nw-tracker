/**
 * `broker.dividend_statement` → dividend breakdowns (`movement_dividend_details`). The feeder
 * (ingest: `fintual/accionesDocs.ts`) reads Fintual's «Acciones» documents — the Alpaca monthly
 * cartola and the certificado de eventos de capital — and sends what each prints.
 *
 * The ledger already holds every Fintual dividend as a `dividend_payout` transfer (equity →
 * Fintual USD) booked from the notification mail or the certificado CSV at the NET amount the
 * account received. What those sources never carry is the gross and the US withholding, and
 * that is what the Alpaca monthly cartola and the on-request certificado de eventos de capital
 * print. This importer pairs each printed dividend with its ledger row and writes the breakdown;
 * it never creates or changes a movement.
 *
 * Pairing: same instrument (the ticker's one account) → Fintual USD, the printed NET to the
 * cent, within ±5 days of the printed date — the same window the e-mail and certificado
 * imports use, because a reinvested dividend is dated on its DRIP day up to five days after
 * the payment (paid 07-31, booked 08-05). A ledger row that disagrees, or several that match, is a
 * CONFLICT that fails the step. So is a printed dividend with no ledger row at all while it is
 * recent ({@link LATE_DOCUMENT_RECENT_DAYS}): a dividend the broker just paid and the ledger lacks
 * is exactly what must not pass as an ok log line. An older one is a `history_gap`: the mail or
 * certificate that books it may be gone for good, so nothing is booked and the step passes, with
 * the gap in the answer for ingest's standing notice and in `broker_dividend_gaps` for the tax
 * pages. The same net booked near that day under another account is no gap but a row that disagrees
 * (`dividendPayoutsElsewhere`). Sweep interest is reported, not booked.
 */
import { addDaysIso, daysBetweenIso, type BrokerDividendStatementApplyDetails, type BrokerDividendStatementPayload } from "nw-tracker-contracts";
import { accountsWithEquityTicker } from "./accountEquityTicker.js";
import { accountOrNull, brokerAdapter, dividendPayoutsElsewhere, fintualUsdAccountId, pairDividendPayout } from "./brokerAdapter.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { LATE_DOCUMENT_RECENT_DAYS } from "./documentLateDays.js";
import {
  DIVIDEND_DETAIL_SOURCE_RANK,
  getMovementDividendDetail,
  upsertMovementDividendDetail,
  type DividendDetailUpsertOutcome,
  type MovementDividendDetailInput,
} from "./movementDividendDetails.js";

/** Each printed amount is rounded to the cent; gross − tax and the ledger's net can differ by one. */
const AMOUNT_TOLERANCE = 0.015;

/** One dividend as a document prints it, whichever document. */
export type PrintedDividend = {
  date: string;
  symbol: string;
  gross: number;
  withholding: number;
  net: number;
  per_share?: number | null;
  position_qty?: number | null;
  record_date?: string | null;
  withholding_rate_pct?: number | null;
  /** Who withheld the tax, when the document names it. */
  withholding_jurisdiction?: string | null;
  tax_country?: string | null;
};

export type FintualDividendDetailPlan = {
  printed: PrintedDividend;
  source: "fintual_cartola" | "fintual_certificado";
  source_ref: string;
  /** The `dividend_payout` movement the printed dividend describes, when exactly one matches. */
  movement_id: number | null;
  already_recorded: boolean;
  conflict: string | null;
  /** No ledger row, and too old to expect one: not booked, and no conflict. */
  history_gap: boolean;
};

/** Whether a printed dividend with no ledger row is old enough to be a gap in history. */
function isOldDividend(p: PrintedDividend, today: string): boolean {
  return p.date < addDaysIso(today, -LATE_DOCUMENT_RECENT_DAYS);
}

function detailInput(movementId: number, plan: FintualDividendDetailPlan): MovementDividendDetailInput {
  const p = plan.printed;
  return {
    movement_id: movementId,
    gross_amount: p.gross,
    withholding_amount: p.withholding,
    currency: "usd",
    withholding_rate_pct: p.withholding_rate_pct ?? null,
    withholding_jurisdiction: p.withholding_jurisdiction ?? null,
    tax_residency_country: p.tax_country ?? null,
    per_share_amount: p.per_share ?? null,
    position_qty: p.position_qty ?? null,
    record_date: p.record_date ?? null,
    pay_date: p.date,
    broker_event_id: null,
    source: plan.source,
    source_ref: plan.source_ref,
  };
}

export function planFintualDividendDetails(
  printed: readonly PrintedDividend[],
  source: FintualDividendDetailPlan["source"],
  sourceRef: string,
  /** `fintualUsd` null: no Fintual dollar wallet account on file, so no row can pair. */
  accounts?: { holderFor: (ticker: string) => number[]; fintualUsd: number | null },
  today: string = chileCalendarTodayYmd()
): FintualDividendDetailPlan[] {
  const holderFor = accounts?.holderFor ?? accountsWithEquityTicker;
  const fintualUsd = accounts ? accounts.fintualUsd : fintualUsdAccountId();
  const adapter = brokerAdapter("fintual");
  return printed.map((p) => {
    const base: FintualDividendDetailPlan = {
      printed: p,
      source,
      source_ref: sourceRef,
      movement_id: null,
      already_recorded: false,
      conflict: null,
      history_gap: false,
    };
    const holders = holderFor(p.symbol);
    const unbooked = (conflict: string): FintualDividendDetailPlan => {
      // Another ticker's dividend of the same net and days, printed here too, explains its own account's row.
      const twins = printed.filter((o) => o.symbol !== p.symbol && Math.abs(o.net - p.net) <= AMOUNT_TOLERANCE && Math.abs(daysBetweenIso(p.date, o.date)) <= adapter.dividendPairingWindowDays);
      const explained = new Set(twins.flatMap((o) => holderFor(o.symbol)).filter((id) => !holders.includes(id)));
      const elsewhere = dividendPayoutsElsewhere(adapter, { ymd: p.date, net: p.net, holderIds: holders, brokerUsdId: fintualUsd, amountTolerance: AMOUNT_TOLERANCE, explained });
      if (elsewhere.length > 0) {
        const rows = elsewhere.map((r) => `movement ${r.id}, ${r.occurred_on}`).join("; ");
        return { ...base, conflict: `${conflict}, but the ledger holds a dividend of ${p.net} under another account (${rows}) — reconcile the ticker or the account` };
      }
      return isOldDividend(p, today) ? { ...base, history_gap: true } : { ...base, conflict };
    };
    if (fintualUsd == null) return unbooked("there is no Fintual dollar wallet account");
    if (holders.length === 0) return unbooked(`no account holds ${p.symbol} — create the position before importing its dividend`);
    if (holders.length > 1) return { ...base, conflict: `several accounts hold ${p.symbol}` };
    const paired = pairDividendPayout(adapter, {
      symbol: p.symbol,
      ymd: p.date,
      net: p.net,
      holderId: holders[0]!,
      brokerUsdId: fintualUsd,
      amountTolerance: AMOUNT_TOLERANCE,
      printedAs: "the document prints net",
    });
    if (paired.conflict != null) return paired.no_row ? unbooked(paired.conflict) : { ...base, conflict: paired.conflict };
    const movementId = paired.movement_id;
    // Recorded already when the same amounts stand from this document class or a better one —
    // the writer would leave such a row alone (a second certificado is provenance only), so
    // the report says so instead of promising a write.
    const existing = getMovementDividendDetail(movementId);
    const alreadyRecorded =
      existing != null &&
      DIVIDEND_DETAIL_SOURCE_RANK[existing.source] >= DIVIDEND_DETAIL_SOURCE_RANK[source] &&
      Math.abs(existing.gross_amount - p.gross) <= AMOUNT_TOLERANCE &&
      Math.abs(existing.withholding_amount - p.withholding) <= AMOUNT_TOLERANCE;
    return { ...base, movement_id: movementId, already_recorded: alreadyRecorded };
  });
}

export function applyFintualDividendDetails(
  plans: readonly FintualDividendDetailPlan[]
): { movement_id: number; outcome: DividendDetailUpsertOutcome }[] {
  const out: { movement_id: number; outcome: DividendDetailUpsertOutcome }[] = [];
  db.transaction(() => {
    for (const plan of plans) {
      if (plan.movement_id == null || plan.conflict != null) continue;
      const { outcome } = upsertMovementDividendDetail(detailInput(plan.movement_id, plan));
      out.push({ movement_id: plan.movement_id, outcome });
    }
  })();
  return out;
}

/** Keeps `broker_dividend_gaps` as this document's dividends stand; a dividend two documents print is one row. */
function settleDividendGaps(broker: BrokerDividendStatementPayload["broker"], plans: readonly FintualDividendDetailPlan[]): void {
  const add = db.prepare(`INSERT OR IGNORE INTO broker_dividend_gaps (broker, paid_on, symbol, net_amount_minor, currency) VALUES (?, ?, ?, ?, 'usd')`);
  const end = db.prepare(`DELETE FROM broker_dividend_gaps WHERE broker = ? AND paid_on = ? AND symbol = ? AND net_amount_minor = ? AND currency = 'usd'`);
  for (const { printed: p, history_gap } of plans) (history_gap ? add : end).run(broker, p.date, p.symbol, toMinorIn(p.net, "usd"));
}

export function applyBrokerDividendStatement(
  payload: BrokerDividendStatementPayload,
  today: string = chileCalendarTodayYmd()
): BrokerDividendStatementApplyDetails {
  const source = payload.document.kind === "monthly_statement" ? "fintual_cartola" : "fintual_certificado";
  // The document only adds a breakdown to dividends the wallet's mails booked: with no wallet
  // account there is nothing to pair with, and a document with a recent dividend waits staged for
  // the mail import. Old ones are gaps, as with any other missing row.
  const fintualUsd = accountOrNull(() => fintualUsdAccountId());
  if (fintualUsd == null && payload.dividends.some((d) => !isOldDividend(d, today))) {
    throw new IngestRefusal(
      "undeclared_account",
      `broker.dividend_statement: «${payload.document.name}» prints ${payload.dividends.length} dividend(s) and there is no Fintual dollar wallet account yet — it is created by the first Fintual mail that names it (import:fintual-emails), then this document is taken`
    );
  }
  const plans = planFintualDividendDetails(payload.dividends, source, payload.document.name, { holderFor: accountsWithEquityTicker, fintualUsd }, today);
  settleDividendGaps(payload.broker, plans);
  const outcomes = new Map<number, string>();
  for (const o of applyFintualDividendDetails(plans)) outcomes.set(o.movement_id, o.outcome);
  return {
    dividends: plans.map((plan, i) => ({
      dividend: payload.dividends[i]!,
      movement_id: plan.movement_id,
      already_recorded: plan.already_recorded,
      conflict: plan.conflict,
      history_gap: plan.history_gap,
      outcome: plan.movement_id != null && plan.conflict == null ? (outcomes.get(plan.movement_id) ?? null) : null,
    })),
  };
}
