import type { CcInstallmentPurchaseComputed } from "../../types";
import type { ExpenseVendorSource } from "../../components/credit-card/ExpenseVendorLabel";

/** A card plan read as its expense lines read it (name, the bank's text behind it, the receipt link). */
export function purchaseVendorSource(p: CcInstallmentPurchaseComputed): ExpenseVendorSource {
  return {
    name: p.name,
    name_detail: p.name_detail,
    link_label: p.link_label,
    payment_receipt: p.payment_receipt,
  };
}
