/**
 * What the rules for movements written from mail (card payment receipts, Fintual withdrawals,
 * transfer notices) and for converted card payments make of a database, without writing to it: JSON
 * on stdout. Run it on a copy of the live database at two commits and diff the outputs to see what a
 * change to those rules does to real data; on one commit, every list but `unconfirmed` and
 * `receipts` should be empty.
 *
 * - `cartola_months_off`: each cartola on file whose printed opening or closing balance the ledger
 *   does not read on that day, by the bank's posting days (the sum the import guard holds to it).
 * - `anchor_findings`: the nightly check's own verdict on each account (`checkCheckingAnchors`).
 * - `unconfirmed`: every movement written from mail no bank document has confirmed, and whether its
 *   check calls it overdue today; `held_out_of_bank_sums` is what they add up to per account, the
 *   difference between the balance shown and the one held to the bank's documents.
 * - `converted_card_payments`: pairs whose card evidence is gone (must be none: nothing is paired
 *   while one exists) and pairs whose transfer is dated another day than the card credited it (the
 *   days in between show the payment as cash gone and debt not yet credited).
 * - `receipts`: the stored answers to card payment receipts by status, and the ones last answered
 *   «waiting»: those are sent again on every run, so the next run decides them under the rule on file.
 *
 *   NW_TRACKER_TEST_DB=<absolute path of a copy> npx tsx scripts/report-mail-written-movements.ts
 *
 * Importing db.ts applies pending migrations to the database it opens, so it refuses to run
 * without `NW_TRACKER_TEST_DB` unless `--primary` is given.
 */
const primary = process.argv.includes("--primary");
if (!process.env.NW_TRACKER_TEST_DB && !primary) {
  console.error(
    "report-mail-written-movements: set NW_TRACKER_TEST_DB=<database> to choose the database, or pass --primary to read the " +
      "primary database (importing db.ts applies its pending migrations)."
  );
  process.exit(2);
}
if (process.env.NW_TRACKER_TEST_DB && primary) {
  console.error("report-mail-written-movements: --primary and NW_TRACKER_TEST_DB both given — pick one database.");
  process.exit(2);
}

const { db } = await import("../src/db.js");
const { chileCalendarTodayYmd } = await import("../src/chileDate.js");
const { cartolaClosingDay, cartolaOpeningDay } = await import("../src/checkingCartolaMonthBounds.js");
const { checkingMovementBalanceClpAt, storedCheckingLedgerAnchor, sumClpThroughBankPostedDate } = await import("../src/checkingCartolaBalances.js");
const { cartolaLedgerBalanceAt } = await import("../src/checkingCartolaLedgerGuard.js");
const { checkCheckingAnchors } = await import("../src/ledgerIntegrity.js");
const { listOverdueUnconfirmedSyntheticCcPayments } = await import("../src/santanderSyntheticCcPayments.js");
const { listOverdueUnconfirmedSyntheticRetiros } = await import("../src/fintualSyntheticRetiros.js");
const { listOverdueTransferNoticeMovements } = await import("../src/transferNoticeMovements.js");
const { ccPaymentPairingsWithoutEvidence, describeCcPaymentPairing, listCcPaymentPairings } = await import("../src/ccPaymentMirrorEvidence.js");

const today = chileCalendarTodayYmd();
const accountName = (id: number): string => (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(id) as { name: string }).name;

const cartolaMonthsOff: { account: string; period_month: string; at: "opening" | "closing"; day: string; printed: number; ledger: number }[] = [];
for (const c of db
  .prepare(
    `SELECT account_id, period_month, period_from, period_to, saldo_inicial_clp, saldo_final_clp FROM checking_cartola_imports
     ORDER BY account_id, period_month`
  )
  .all() as { account_id: number; period_month: string; period_from: string | null; period_to: string | null; saldo_inicial_clp: number | null; saldo_final_clp: number | null }[]) {
  const anchor = storedCheckingLedgerAnchor(c.account_id);
  if (anchor == null) continue; // reported by `anchor_findings`
  for (const [at, day, printed] of [
    ["opening", cartolaOpeningDay(c), c.saldo_inicial_clp],
    ["closing", cartolaClosingDay(c), c.saldo_final_clp],
  ] as const) {
    if (printed == null) continue;
    const ledger = cartolaLedgerBalanceAt(c.account_id, day, anchor.amount_clp);
    if (ledger !== printed) cartolaMonthsOff.push({ account: accountName(c.account_id), period_month: c.period_month, at, day, printed, ledger });
  }
}

const overdue = new Set([
  ...listOverdueUnconfirmedSyntheticCcPayments(today).map((o) => o.movement_id),
  ...listOverdueUnconfirmedSyntheticRetiros(today).map((o) => o.movement_id),
  ...listOverdueTransferNoticeMovements(today).map((o) => o.movement_id),
]);
// Each record's account is the one whose bank documents confirm it.
const unconfirmed = (
  db
    .prepare(
      `SELECT 'card_payment_receipt' AS source, s.movement_id, m.from_account_id AS account_id, s.paid_on AS day FROM santander_synthetic_cc_payment_transfers s
         JOIN movements m ON m.id = s.movement_id WHERE s.confirmed_on IS NULL
       UNION ALL
       SELECT 'fintual_withdrawal', s.movement_id, m.to_account_id, s.paid_on FROM fintual_synthetic_retiro_transfers s
         JOIN movements m ON m.id = s.movement_id WHERE s.confirmed_on IS NULL
       UNION ALL
       SELECT 'transfer_notice', s.movement_id, s.account_id, s.notice_date FROM transfer_notice_movements s
        WHERE s.confirmed_on IS NULL AND s.movement_id IS NOT NULL
       ORDER BY 4, 2`
    )
    .all() as { source: string; movement_id: number; account_id: number; day: string }[]
).map((r) => ({ ...r, account: accountName(r.account_id), overdue: overdue.has(r.movement_id) }));

const heldOutOfBankSums = [...new Set(unconfirmed.map((r) => r.account_id))].map((id) => {
  const shown = checkingMovementBalanceClpAt(id, today);
  const bank = sumClpThroughBankPostedDate(id, today);
  return { account: accountName(id), shown, held_to_bank_documents: bank, difference: shown - bank };
});

const offCardDay = db
  .prepare(
    `SELECT mm.transfer_movement_id, m.occurred_on AS paid_on, mm.in_occurred_on AS card_credited_on
       FROM movement_mirror_merges mm JOIN movements m ON m.id = mm.transfer_movement_id
      WHERE mm.in_movement_id IS NULL AND mm.in_occurred_on IS NOT m.occurred_on
      ORDER BY m.occurred_on, m.id`
  )
  .all() as { transfer_movement_id: number; paid_on: string; card_credited_on: string }[];

const receiptAnswers = db
  .prepare(`SELECT source_ref, details_json, applied_at FROM ingest_documents WHERE kind = 'card.payment_receipt' ORDER BY applied_at, source_ref`)
  .all() as { source_ref: string; details_json: string | null; applied_at: string }[];
const receiptStatus = (r: { details_json: string | null }): string =>
  // json-ok: details_json is the ingest receiver's own JSON.stringify of the apply result
  r.details_json == null ? "none" : String((JSON.parse(r.details_json) as { status?: unknown }).status);
const byStatus: Record<string, number> = {};
for (const r of receiptAnswers) byStatus[receiptStatus(r)] = (byStatus[receiptStatus(r)] ?? 0) + 1;

console.log(
  JSON.stringify(
    {
      today,
      cartola_months_off: cartolaMonthsOff,
      anchor_findings: checkCheckingAnchors().findings,
      unconfirmed,
      held_out_of_bank_sums: heldOutOfBankSums,
      converted_card_payments: {
        pairs: listCcPaymentPairings().length,
        without_evidence: ccPaymentPairingsWithoutEvidence().map(describeCcPaymentPairing),
        off_card_day: offCardDay,
      },
      receipts: {
        by_status: byStatus,
        waiting: receiptAnswers.filter((r) => receiptStatus(r) === "waiting_for_bank_document").map((r) => ({ source_ref: r.source_ref, applied_at: r.applied_at })),
      },
    },
    null,
    2
  )
);
