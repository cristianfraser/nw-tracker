/**
 * `mortgage.payment_receipt` v2: a mortgage lender's receipt for one cuota paid online (MetLife
 * Hipotecario's «Pago de dividendo realizado» mail), stored once whatever mail repeats it. It needs
 * no loan on file and writes no charge: which card or account line paid it is decided when the
 * expense links sync (`mortgageReceiptCharges.ts`).
 */
import type { MortgagePaymentReceiptApplyDetails, MortgagePaymentReceiptPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { requestExpenseLinkSync } from "./expenseLinkSync.js";
import { storeOnce } from "./ingestReceiver.js";

type ReceiptFacts = Pick<MortgagePaymentReceiptPayload, "paid_on" | "amount_clp" | "credit_number" | "dividend_number" | "due_on">;

export function applyMortgagePaymentReceipt(payload: MortgagePaymentReceiptPayload, messageId: string): MortgagePaymentReceiptApplyDetails {
  storeOnce([payload], {
    table: "mortgage_payment_receipts",
    key: (p) => `${p.lender}|${p.transaction_id}`,
    load: (p) =>
      db
        .prepare(
          `SELECT paid_on, amount_clp, credit_number, dividend_number, due_on FROM mortgage_payment_receipts WHERE lender = ? AND transaction_id = ?`
        )
        .get(p.lender, p.transaction_id) as ReceiptFacts | undefined,
    row: (p): ReceiptFacts => ({
      paid_on: p.paid_on,
      amount_clp: p.amount_clp,
      credit_number: p.credit_number,
      dividend_number: p.dividend_number,
      due_on: p.due_on,
    }),
    insert: (p) => {
      db.prepare(
        `INSERT INTO mortgage_payment_receipts (lender, transaction_id, paid_on, amount_clp, credit_number, dividend_number, due_on, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(p.lender, p.transaction_id, p.paid_on, p.amount_clp, p.credit_number, p.dividend_number, p.due_on, messageId);
    },
  });
  const { id } = db
    .prepare(`SELECT id FROM mortgage_payment_receipts WHERE lender = ? AND transaction_id = ?`)
    .get(payload.lender, payload.transaction_id) as { id: number };
  requestExpenseLinkSync();
  return { receipt_id: id, detail: `dividend ${payload.dividend_number} (${payload.amount_clp} CLP, ${payload.paid_on}) on file` };
}
