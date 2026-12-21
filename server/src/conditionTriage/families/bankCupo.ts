/**
 * `bank-cupo:<account>:<currency>` (docs/card-triage-plan.md §3): the bank's «cupo utilizado» against
 * what the app says the card owes in that currency (`ccBankCupoCheck.ts`). Tier `synthetic`.
 *
 * - The slice: the card's last 20 cupo snapshots in the currency with their stored verdicts (never
 *   the bank account number or the plastic: neither decides the verdict), the newest verdict's terms
 *   (the closed bill, the plan cuotas not billed yet, the open lines), and the open cycle's lines in
 *   the currency, read by the rule `ccOwedByCurrency` reads them with.
 * - Explanation classes (`explain.ts`): `indeterminate` — the newest snapshot's feed states another
 *   close than the app's; `open_line` — exactly one open line equals the difference (the bank dropped
 *   or annulled a purchase the app still counts, or the app lacks one the bank counts); `none`.
 * - The rules give verdicts only, never an action: `indeterminate` is transient (the close's
 *   statement or feed arrives within days); `open_line` asks once whether the bank annulled that
 *   purchase (an annulment is the owner's «Anulada por el banco», never written from here).
 * - The reproduction: a new card master of an issuer that names its card by its plastic (no
 *   contract-number table: `bci`), an invented plastic, the open lines written through the listing
 *   writer (`applyCardUnbilledMovements`) under invented merchants, days moved back a few days, each
 *   snapshot's «cupo utilizado» set from the app's owed less the class's difference and judged by
 *   the check itself (`judgeLatestBankCupoCapture`). A real card's closed bills and plans are not
 *   planted, so the terms are context in the bundle and no part of the signature.
 */
import { cardUnbilledMovementsKind } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { ymCompare } from "../../calendarMonth.js";
import { applyCardUnbilledMovements } from "../../cardUnbilledMovementsApply.js";
import { facturacionMonthByStatementDate } from "../../cards/facturacionByStatementDate.js";
import { lastClosedBillingMonthForAccount } from "../../cards/facturacion.js";
import { findLines, supersededOneShotLineIds } from "../../cards/purchases.js";
import { judgeBankCupo, judgeLatestBankCupoCapture, type BankCupoCheckStatus, type BankCupoSnapshot } from "../../ccBankCupoCheck.js";
import { statementLineDateIso } from "../../ccInstallmentPayBy.js";
import { cardLineNativeAmount } from "../../ccLineFrameAmount.js";
import { ccOwedByCurrency, ccOwedTotalIn, owedStreamIn, type CcOwedByCurrency } from "../../ccOwedByCurrency.js";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { stream } from "../../demoData/rng.js";
import { currencyMinorDigits, roundToCurrency } from "../../displayUnits.js";
import { sameQuestion, type FindingDraft, type RulesFinding } from "../investigate/explain.js";
import { explainSlice } from "../investigate/explain.js";
import { chileDay, sliceAccount, type BankCupoSlice, type SliceMovement, type SliceRead } from "../investigate/slice.js";
import { drawInCoin, plantAccount, shiftInstant, sliceNumbers, type Synthesis } from "../investigate/synthesize.js";
import type { RulesContext, TriageFamilyModule } from "./types.js";

const PREFIX = "bank-cupo:";
/** The issuer a reproduction plants its card under: it names its card by the plastic's last four. */
const SYNTHETIC_ISSUER = "bci";

function parseKey(key: string): { account: number; currency: string } {
  const [, accountText, currency] = key.split(":");
  const account = Number(accountText);
  if (!key.startsWith(PREFIX) || !Number.isInteger(account) || account <= 0 || !currency) throw new Error(`slice: ${key} is not a bank-cupo key`);
  return { account, currency };
}

type ReadRow = {
  id: number;
  issuer: string;
  observed_at: string;
  cupo_utilizado: number;
  feed_close_iso: string | null;
  status: BankCupoCheckStatus | null;
  app_owed: number | null;
  diff: number | null;
  detail: string | null;
};

const READS_SQL = `SELECT s.id, c.issuer, c.observed_at, s.cupo_utilizado, s.feed_close_iso, k.status, k.app_owed, k.diff, k.detail
  FROM cc_bank_cupo_snapshots s
  JOIN cc_bank_cupo_captures c ON c.id = s.capture_id
  LEFT JOIN cc_bank_cupo_checks k ON k.snapshot_id = s.id
  WHERE s.account_id = ? AND s.currency = ? AND c.observed_at IS NOT NULL`;

/** The open cycle's one-shot lines in `currency`, as `ccOwedByCurrency` counts them. */
function openCycleLines(account: number, currency: string, asOfYmd: string): SliceMovement[] {
  const lastClosed = lastClosedBillingMonthForAccount(account, asOfYmd);
  const monthByDate = facturacionMonthByStatementDate(account);
  const out: SliceMovement[] = [];
  for (const l of findLines({ accountId: account, currency, excludeLineIds: supersededOneShotLineIds(account) })) {
    const month = monthByDate.get(l.statement_date);
    if (!month) throw new Error(`slice: account ${account}'s statement ${l.statement_date} belongs to no facturación`);
    if ((lastClosed && ymCompare(month, lastClosed) <= 0) || l.installment_flag === 1) continue;
    const native = cardLineNativeAmount({ ...l, installment_flag: 0 });
    if (native == null) continue;
    const day = statementLineDateIso(l);
    if (day == null) throw new Error(`slice: card line ${l.line_id} has no day`);
    out.push({
      id: l.line_id,
      occurred_on: day,
      flow_kind: l.kind,
      effect: native.amount,
      amount: native.amount,
      currency: native.currency,
      counter_amount: null,
      counter_currency: null,
      units_delta: null,
      from_role: null,
      to_role: null,
      account_role: "card",
      note: l.merchant,
      held_before: null,
    });
  }
  return out.sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.id - b.id);
}

function storedTerms(detail: string | null, currency: string): BankCupoSlice["terms"] {
  if (detail == null) return { facturado: 0, installment_remainder: 0, open_cycle_lines: 0 };
  // json-ok: the cupo check's own stored detail (`CheckDetail` in ccBankCupoCheck.ts)
  const owed = (JSON.parse(detail) as { owed: CcOwedByCurrency | null }).owed;
  if (owed == null) return { facturado: 0, installment_remainder: 0, open_cycle_lines: 0 };
  const s = owedStreamIn(owed, currency);
  return { facturado: s.facturado, installment_remainder: s.installment_remainder, open_cycle_lines: s.open_cycle_lines };
}

function bankCupoSlice(key: string, windowDays: number): BankCupoSlice {
  const { account, currency } = parseKey(key);
  const rows = (db.prepare(`${READS_SQL} ORDER BY c.observed_at DESC, s.id DESC LIMIT 20`).all(account, currency) as ReadRow[]).reverse();
  const newest = rows.at(-1);
  const first = rows[0];
  if (!newest || !first) throw new Error(`slice: no bank cupo snapshot for ${key}`);
  let streak = 0;
  const reads: SliceRead[] = rows.map((r) => {
    if (r.status == null) throw new Error(`slice: bank cupo snapshot ${r.id} was never judged`);
    if (r.status === "mismatch") streak += 1;
    else if (r.status === "ok") streak = 0;
    return { id: r.id, read_at: r.observed_at, day: chileDay(r.observed_at), stated: r.cupo_utilizado, app: r.app_owed ?? 0, diff: r.diff ?? 0, status: r.status, streak, list_compared_at: null };
  });
  const lastOk = rows.filter((r) => r.status === "ok").at(-1);
  const readDay = chileDay(newest.observed_at);
  // The verdict on the ledger as it stands (the stored one may predate a fix).
  const snapshot = db
    .prepare(
      `SELECT s.id, s.account_id, s.currency, c.observed_at, s.plastic_last4, s.cupo_total, s.cupo_utilizado, s.cupo_disponible, s.feed_close_iso
       FROM cc_bank_cupo_snapshots s JOIN cc_bank_cupo_captures c ON c.id = s.capture_id WHERE s.id = ?`
    )
    .get(newest.id) as BankCupoSnapshot;
  const judged = judgeBankCupo(snapshot, ccOwedByCurrency(account, readDay));
  const terms = storedTerms(newest.detail, currency);
  return {
    family: PREFIX,
    key,
    issuer: newest.issuer,
    account,
    currency,
    window_days: windowDays,
    since: addDaysIso(chileDay((lastOk ?? first).observed_at), -windowDays),
    accounts: [sliceAccount(account, "card")],
    terms,
    opening_cash: roundToCurrency(terms.facturado + terms.installment_remainder, currency) || 0,
    movements: openCycleLines(account, currency, readDay),
    reads,
    last_ok_read_at: lastOk?.observed_at ?? null,
    list_problems: [],
    diff: judged.diff ?? 0,
    within_tolerance: judged.status === "ok",
    tolerance: 10 ** -currencyMinorDigits(currency) / 2,
  };
}

/** The question `open_line` asks once. */
const ANNULLED_QUESTION = "Did the bank annul or drop this purchase, so its cupo no longer counts it?";

function laterDay(a: string, b: string): string {
  return a > b ? a : b;
}

function bankCupoRules(slice: BankCupoSlice, ctx: RulesContext): RulesFinding | null {
  const explanation = explainSlice(slice);
  const newest = slice.reads.at(-1);
  if (newest == null) return null;
  const readEvidence = { kind: "read" as const, ref: `cc_bank_cupo_snapshots:${newest.id}`, note: `status ${newest.status}, streak ${newest.streak}` };
  const base = { missing_evidence: null, disclosure: "none" as const, reproduced: null, reproduction: null, model: "rules" };
  if (explanation.class === "indeterminate") {
    const draft: FindingDraft = {
      ...base,
      verdict: "transient",
      confidence: "medium",
      summary: "The bank's feed states another close than the app's latest, so the two figures frame the debt across different bills. The close's statement or feed brings them into one frame.",
      evidence: [readEvidence],
      options: [],
      questions: [],
      expect_by: laterDay(addDaysIso(newest.day, 3), addDaysIso(chileWallClockAt(ctx.now).ymd, 1)),
    };
    return { draft, answers_seen: [] };
  }
  const line = explanation.matching_movements[0];
  if (explanation.class !== "open_line" || line == null || slice.diff <= 0) return null;
  // Asked once: an answer leaves the case to the reproduction.
  if (ctx.answers.some((a) => a.question != null && sameQuestion(a.question, ANNULLED_QUESTION))) return null;
  const draft: FindingDraft = {
    ...base,
    verdict: "unknown",
    confidence: "medium",
    summary: `The app counts the open purchase «${line.note ?? line.flow_kind ?? "line"}» of ${line.occurred_on}, and the bank's cupo is exactly that much lower: the bank may have annulled it without a credit.`.slice(0, 800),
    evidence: [{ kind: "row", ref: `cc_statement_lines:${line.id}`, note: "Its amount is the whole difference." }, readEvidence],
    options: [],
    questions: [{ id: "q1", text: ANNULLED_QUESTION, choices: ["Yes, annulled", "No, it stands"], blocks: false }],
    expect_by: null,
  };
  return { draft, answers_seen: [] };
}

/** An invented plastic: four digits no card master holds. */
function inventLast4(rng: ReturnType<typeof stream>): string {
  for (let i = 0; i < 50; i++) {
    const last4 = String(rng.int(1000, 9999));
    if (db.prepare(`SELECT 1 FROM credit_card_account_config WHERE card_last4 = ?`).get(last4) == null) return last4;
  }
  throw new Error("synthesize: no free plastic in 50 tries");
}

/** A shift of 1–30 days back that lands no real day on a real day. */
function pickShift(rng: ReturnType<typeof stream>, realDays: ReadonlySet<string>): number {
  const fits = (k: number) => [...realDays].every((d) => !realDays.has(addDaysIso(d, -k)));
  const start = rng.int(1, 30);
  for (let i = 0; i < 30; i++) {
    const k = ((start - 1 + i) % 30) + 1;
    if (fits(k)) return -k;
  }
  throw new Error("synthesize: no day shift of up to 30 days keeps the real days out");
}

/** A merchant a planted line of that kind is classified by: a payment or credit by the bank's wording, a charge by an invented shop. */
function plantedMerchant(kind: string | null, index: number): string {
  if (kind === "card_payment") return "PAGO TARJETA";
  if (kind === "card_refund") return "NOTA DE CREDITO";
  return `ZQ SHOP ${index + 1}`;
}

function synthesizeBankCupo(real: BankCupoSlice, seed: number): Synthesis {
  return db.transaction(() => {
    const rng = stream(seed, `triage|${real.key}`);
    const avoid = sliceNumbers(real);
    const digits = currencyMinorDigits(real.currency);
    const draw = (x: number) => drawInCoin(rng, x, avoid, digits);
    // Days move back a few, onto no day of the real slice: the planted lines stay in the open cycle.
    const realDays = new Set([...real.movements.map((m) => m.occurred_on), ...real.reads.map((r) => r.day)]);
    const shift = pickShift(rng, realDays);
    const day = (ymd: string) => addDaysIso(ymd, shift);
    const own = real.accounts[0];
    if (own == null) throw new Error("synthesize: the slice has no card");
    const account = plantAccount(own.group_slug, `${SYNTHETIC_ISSUER} card`, null);
    const last4 = inventLast4(rng);
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer) VALUES (?, 21, 20, ?, ?)`
    ).run(account, last4, SYNTHETIC_ISSUER);

    const explanation = explainSlice(real);
    const amounts = real.movements.map((m) => draw(m.amount));
    const newest = real.reads.at(-1);
    if (newest == null) throw new Error("synthesize: the slice has no read");
    if (real.movements.length > 0) {
      const payload = cardUnbilledMovementsKind.payload.parse({
        observed_at: shiftInstant(newest.read_at, shift),
        cards: [
          {
            account: { issuer: SYNTHETIC_ISSUER, number: last4 },
            close: null,
            lines: real.movements.map((m, i) => {
              const merchant = plantedMerchant(m.flow_kind, i);
              const amount = amounts[i] ?? 0;
              return { date: day(m.occurred_on), merchant, currency: real.currency, amount, raw_text: `${day(m.occurred_on)} ${merchant} ${amount}` };
            }),
          },
        ],
      });
      applyCardUnbilledMovements(payload, `triage-synthetic-${seed}-listing.json`);
    }

    const matching = explanation.matching_movements[0];
    const explainingAmount = matching == null ? null : (amounts[real.movements.indexOf(matching)] ?? null);
    const drawn = new Map<number, number>();
    for (const r of real.reads) {
      const observedAt = shiftInstant(r.read_at, shift);
      const owed = ccOwedTotalIn(ccOwedByCurrency(account, chileDay(observedAt)), real.currency);
      const diff =
        r.status !== "mismatch" ? 0 : r === newest && explanation.class === "open_line" && explainingAmount != null ? explainingAmount : (drawn.get(r.diff) ?? draw(r.diff));
      drawn.set(r.diff, diff);
      const used = roundToCurrency(owed - diff, real.currency);
      const total = roundToCurrency(Math.max(used, 0) * 2 + 10 ** (6 - digits), real.currency);
      const capture = Number(
        db
          .prepare(`INSERT INTO cc_bank_cupo_captures (source_file, observed_at, issuer) VALUES (?, ?, ?)`)
          .run(`triage-synthetic-${seed}-${r.id}.json`, observedAt, SYNTHETIC_ISSUER).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO cc_bank_cupo_snapshots (capture_id, account_id, currency, bank_account, plastic_last4, cupo_total, cupo_utilizado, cupo_disponible, feed_close_iso)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        capture,
        account,
        real.currency,
        last4,
        last4,
        total,
        used,
        roundToCurrency(total - used, real.currency),
        // A close the planted card has never had: the check cannot compare.
        r.status === "indeterminate" ? addDaysIso(chileDay(observedAt), -5) : null
      );
      judgeLatestBankCupoCapture({ issuer: SYNTHETIC_ISSUER });
    }
    return { key: `${PREFIX}${account}:${real.currency}`, seed, shift_days: shift, accounts: [account] };
  })();
}

export const bankCupoFamily = {
  cutSlice: bankCupoSlice,
  explain: bankCupoRules,
  missingEvidence: "Deciding it needs a reproduction the model can read, or the owner saying which purchase the bank no longer counts.",
  synthesize: synthesizeBankCupo,
} satisfies TriageFamilyModule<BankCupoSlice>;
