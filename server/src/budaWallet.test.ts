import { describe, expect, it } from "vitest";
import { checkingCreditLooksLikeBudaRetiro, checkingDebitPrintsBuda } from "./budaWallet.js";

describe("budaWallet retiro recognition", () => {
  it("recognises Buda's commercial names in checking inflows", () => {
    expect(checkingCreditLooksLikeBudaRetiro("0123456785 Transf. BUDA COM SPA")).toBe(true);
    expect(checkingCreditLooksLikeBudaRetiro("Agustinas 0123456785 Transf. SURBTC SPA")).toBe(true);
    // Bare transfers without Buda's name are not a reliable signal.
    expect(checkingCreditLooksLikeBudaRetiro("0123456785 Transf.")).toBe(false);
    expect(checkingCreditLooksLikeBudaRetiro("0768106274 Transf. Fintual AGF")).toBe(false);
  });

  it("recognises Buda as the payee a debit prints", () => {
    expect(checkingDebitPrintsBuda("0123456785 Transf a Buda")).toBe(true);
    expect(checkingDebitPrintsBuda("Agustinas 0123456785 Transf. SURBTC SPA")).toBe(true);
    expect(checkingDebitPrintsBuda("0123456785 Transf a Ana Buda")).toBe(false);
    expect(checkingDebitPrintsBuda("Transf. Internet a otro Bancos")).toBe(false);
    expect(checkingDebitPrintsBuda("Compra Nacional BUDA COM")).toBe(false);
  });
});
