import type { FlowCcExpenseLineRow } from "../types";

/** A peso card line's money as the server sends it (requested in pesos, its card billing in pesos). */
export function clpMoney(value: number): Pick<FlowCcExpenseLineRow, "amount" | "converted" | "billing_value"> {
  return {
    amount: { value, currency: "clp" },
    converted: { value, currency: "clp", rate_source: "native" },
    billing_value: { value, currency: "clp" },
  };
}
