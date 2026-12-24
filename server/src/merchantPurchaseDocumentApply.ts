/**
 * `merchant.purchase_document`: stores a merchant's receipt or subscription notices (migration
 * 204) and reports which card charge each receipt names (`merchantExpenseNotes.ts`, which the
 * expense lines read to name every App Store charge). One source (a mail) is stored once: the
 * ingest receiver answers a resend of the same payload `duplicate`, and a source stored with
 * another payload is an `IngestConflict` — nothing is overwritten.
 */
import type { MerchantPurchaseDocumentApplyDetails, MerchantPurchaseDocumentPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { storeOnce } from "./ingestReceiver.js";
import { deriveMerchantChargeLinks } from "./merchantExpenseNotes.js";
import { receiptCoverageOfSource, settleMerchantReceiptCoverage } from "./merchantReceiptCoverage.js";
import { pesosOrDollars } from "./ingestCurrencies.js";

function storeDocuments(payload: MerchantPurchaseDocumentPayload, sourceRef: string, payloadJson: string): void {
  const source = db
    .prepare(
      `INSERT INTO merchant_document_sources (merchant, source_ref, payload_json, received_at)
       VALUES (?, ?, ?, ?)`
    )
    .run(payload.merchant, sourceRef, payloadJson, new Date().toISOString());
  const sourceId = Number(source.lastInsertRowid);
  const insertReceipt = db.prepare(
    `INSERT INTO merchant_receipts (source_id, merchant, issued_on, order_id, card_last4, total_amount, currency)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const insertItem = db.prepare(
    `INSERT INTO merchant_receipt_items (receipt_id, position, app, product, amount, renews, period, icon_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertNotice = db.prepare(
    `INSERT INTO merchant_subscription_notices
       (source_id, merchant, notice, mailed_on, app, plan, price, currency, period,
        purchased_on, next_charge_on, expires_on, card_last4)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const d of payload.documents) {
    if (d.type === "receipt") {
      const receipt = insertReceipt.run(sourceId, payload.merchant, d.issued_on, d.order_id, d.card_last4, d.total.amount, d.total.currency);
      d.items.forEach((i, position) =>
        insertItem.run(Number(receipt.lastInsertRowid), position, i.app, i.product, i.amount, i.renews ? 1 : 0, i.period, i.icon_url)
      );
    } else {
      insertNotice.run(
        sourceId,
        payload.merchant,
        d.notice,
        d.mailed_on,
        d.app,
        d.plan,
        d.price.amount,
        d.price.currency,
        d.period,
        d.purchased_on,
        d.next_charge_on,
        d.expires_on,
        d.card_last4
      );
    }
  }
}

export function applyMerchantPurchaseDocument(
  payload: MerchantPurchaseDocumentPayload,
  sourceRef: string,
  opts?: { today?: string }
): MerchantPurchaseDocumentApplyDetails {
  // The charge matcher compares pesos and dollars (merchantExpenseNotes.ts).
  for (const d of payload.documents) {
    pesosOrDollars(d.type === "receipt" ? d.total.currency : d.price.currency, "merchant.purchase_document");
  }
  const payloadJson = JSON.stringify(payload);
  return db.transaction((): MerchantPurchaseDocumentApplyDetails => {
    storeOnce([payloadJson], {
      table: "merchant_document_sources",
      key: () => sourceRef,
      load: () =>
        db.prepare(`SELECT payload_json FROM merchant_document_sources WHERE source_ref = ?`).get(sourceRef) as
          | { payload_json: string }
          | undefined,
      row: (json) => ({ payload_json: json }),
      insert: (json) => storeDocuments(payload, sourceRef, json),
    });
    settleMerchantReceiptCoverage();
    const matched = deriveMerchantChargeLinks({ merchant: payload.merchant, today: opts?.today });
    const receiptCharges = matched.receipt_charges.get(sourceRef) ?? [];
    const receipts = payload.documents.filter((d) => d.type === "receipt").length;
    return {
      receipt_lines: Array.from({ length: receipts }, (_, i) => receiptCharges[i] ?? null),
      receipt_coverage: receiptCoverageOfSource(sourceRef),
      unresolved: matched.unresolved.map((u) => ({ issued_on: u.issued_on, products: u.products })),
    };
  })();
}
