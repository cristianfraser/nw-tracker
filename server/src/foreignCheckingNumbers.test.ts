import { describe, expect, it } from "vitest";
import { applyBankAccountBalances } from "./bankAccountBalances.js";
import { declareForeignCheckingNumbers } from "./bankAccountNumbers.js";
import { foreignCashCurrencyOf } from "./cashCurrency.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { listForeignCheckingAccountIds } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";

// Euros: the generated person has a dollar cuenta corriente of their own.
const NUMBER = "009900445566";
const SECOND = "009900447788";
const row = (number: string, product: "checking" | "demand_deposit" = "checking", currency = "eur") => ({
  number, product, currency, balance: 0, label: "CTA CORRIENTE MX", status: "ACTIVA",
});
const accountOf = (number: string) =>
  (db.prepare(`SELECT account_id FROM bank_account_numbers WHERE issuer = 'santander' AND number = ?`).get(number) as { account_id: number } | undefined)
    ?.account_id ?? null;
const nameOf = (id: number) => (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(id) as { name: string }).name;

describe("a foreign cuenta corriente of the bank's product summary", () => {
  it("is created with its number, once, and its balance lands on it", () => {
    rolledBack(() => {
      const accounts = [row(NUMBER)];
      const first = applyBankAccountBalances({ issuer: "santander", observed_at: "2020-01-05T02:00:00.000Z", accounts }, "vitest-foreign-a");
      const id = accountOf(NUMBER)!;
      expect(first).toMatchObject({ unknown: [], known: [{ account_id: id, number: NUMBER, currency: "eur" }] });
      expect(foreignCashCurrencyOf(id)).toBe("eur");
      expect(listForeignCheckingAccountIds()).toContain(id);
      expect(nameOf(id)).toBe("Cuenta corriente EUR");
      applyBankAccountBalances({ issuer: "santander", observed_at: "2020-01-06T02:00:00.000Z", accounts }, "vitest-foreign-b");
      expect(accountOf(NUMBER)).toBe(id);

      declareForeignCheckingNumbers("santander", [row(SECOND)]);
      expect(accountOf(SECOND)).not.toBe(id);
      expect(nameOf(accountOf(SECOND)!)).toBe("Cuenta corriente EUR ·7788");
    });
    expect(accountOf(NUMBER)).toBeNull();
  });

  const byHand = (slug: string) =>
    createPanelAccount({
      account: { account_type: "foreign_cash", currency: "eur", name: slug, bucket_slug: "checking_accounts", category_slug: slug, exclude_from_group_totals: false },
    }).account_id;

  it("is the one account of its currency that declares no number", () => {
    rolledBack(() => {
      const id = byHand("vitest_eur_by_hand");
      declareForeignCheckingNumbers("santander", [row(NUMBER)]);
      expect(accountOf(NUMBER)).toBe(id);
    });
  });

  it("stays undeclared when two accounts could be it, and for a product that is no cuenta corriente", () => {
    rolledBack(() => {
      declareForeignCheckingNumbers("santander", [row(SECOND, "demand_deposit"), row(SECOND, "checking", "clp")]);
      expect(accountOf(SECOND)).toBeNull();
      byHand("vitest_eur_one");
      byHand("vitest_eur_two");
      declareForeignCheckingNumbers("santander", [row(NUMBER)]);
      expect(accountOf(NUMBER)).toBeNull();
    });
  });
});
