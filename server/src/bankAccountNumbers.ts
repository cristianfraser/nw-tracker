/**
 * Which account a bank's account number is (`bank_account_numbers`): a peso account by the number its
 * statement prints, a foreign cuenta corriente by the one the bank's product summary lists. A number
 * no account declares takes the account of its product that declares none — one created before its
 * number was known — and otherwise creates its own: two cuentas vista are two accounts. So no account
 * number has to be declared by hand.
 */
import { normalizeAccountNumber, type BankAccountStatementsPayload } from "nw-tracker-contracts";
import { foreignCashCurrencyOf } from "./cashCurrency.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";
import { createImportedAccount } from "./importedAccounts.js";
import { accountIdsUnderCheckingAccounts, listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { kindSlugForAccount } from "./portfolioGroupTree.js";

type NumberedAccount = BankAccountStatementsPayload["account"] & { number: string };

const PRODUCTS = {
  checking: { kind: "cuenta_corriente", assetGroupSlug: "cash_eqs__cuenta_corriente", name: "Cuenta corriente" },
  demand_deposit: { kind: "cuenta_vista", assetGroupSlug: "cash_eqs__cuenta_vista", name: "Cuenta vista" },
} as const;

type DeclaredNumber = { account_id: number; issuer: string; number: string; currency: string };

const declaredNumbers = (): DeclaredNumber[] =>
  db.prepare(`SELECT account_id, issuer, number, currency FROM bank_account_numbers`).all() as DeclaredNumber[];

const insNumber = db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, ?, ?, ?)`);

/** The account that declares `number` in `currency` (pesos unless named), or null. */
export function declaredBankAccountId(issuer: string, number: string, declared = declaredNumbers(), currency = HOME_CURRENCY): number | null {
  const named = declared.filter(
    (r) => r.issuer === issuer && r.currency === currency && normalizeAccountNumber(r.number) === normalizeAccountNumber(number)
  );
  if (named.length > 1) throw new Error(`${issuer} account ·${number.slice(-4)} is declared for ${named.length} accounts`);
  return named[0]?.account_id ?? null;
}

/** The account of a numbered statement, declared or created now. Call it in the import's transaction. */
export function accountForBankNumber({ issuer, product, number }: NumberedAccount): number {
  const { kind, assetGroupSlug, name } = PRODUCTS[product];
  const shown = `${issuer} account ·${number.slice(-4)}`;
  const declared = declaredNumbers();
  const named = declaredBankAccountId(issuer, number, declared);
  if (named != null) {
    if (kindSlugForAccount(named) !== kind) throw new Error(`${shown} is account ${named}, which is no ${kind}`);
    return named;
  }
  const ofKind = listMovementBalanceCashAccountIds().filter((id) => kindSlugForAccount(id) === kind);
  const undeclared = ofKind.filter((id) => !declared.some((r) => r.account_id === id));
  if (undeclared.length > 1) {
    throw new Error(`${shown}: accounts ${undeclared.join(", ")} declare no number, so which one it is cannot be told (bank_account_numbers)`);
  }
  const accountId =
    undeclared[0] ??
    createImportedAccount({
      assetGroupSlug,
      name: ofKind.length === 0 ? name : `${name} ·${number.slice(-4)}`,
      importKey: `import:bank|issuer=${issuer}|number=${number}`,
    });
  insNumber.run(accountId, issuer, number, HOME_CURRENCY);
  return accountId;
}

/**
 * The account and currency of a foreign cuenta corriente known only by its number, for a statement
 * that prints no currency: the number's declaration, else the one currency `namedCurrencies` gives (what
 * other documents say of the number), which declares it. Null when neither tells.
 */
export function foreignAccountForNumber(issuer: string, number: string, namedCurrencies: () => readonly string[]): { accountId: number; currency: string } | null {
  const declared = () =>
    declaredNumbers().filter(
      (r) => r.issuer === issuer && !isHomeCurrency(r.currency) && normalizeAccountNumber(r.number) === normalizeAccountNumber(number)
    );
  let found = declared();
  if (found.length === 0) {
    const named = namedCurrencies().filter((c) => !isHomeCurrency(c));
    if (named.length !== 1) return null;
    declareForeignCheckingNumbers(issuer, [{ number, product: "checking", currency: named[0]! }]);
    found = declared();
  }
  if (found.length > 1) throw new Error(`${issuer} account ·${number.slice(-4)} is declared in ${found.length} foreign currencies`);
  return found[0] ? { accountId: found[0].account_id, currency: found[0].currency } : null;
}

/** The `checking_accounts` bucket new foreign accounts are filed under, and what they are called. */
const FOREIGN_CHECKING = { bucketSlug: "checking_accounts", name: "Cuenta corriente", key: "cuenta_corriente" } as const;

/**
 * Declares the foreign cuentas corrientes a bank's product summary lists and no account declares.
 * Their statements do not print their currency ({@link foreignAccountForNumber}), so the summary is what names it.
 * A number that several accounts without one could be stays undeclared, and is reported as such.
 * Call it in the import's transaction.
 */
export function declareForeignCheckingNumbers(issuer: string, accounts: readonly { number: string; product: string; currency: string }[]): void {
  for (const { number, product, currency } of accounts) {
    if (product !== "checking" || isHomeCurrency(currency)) continue;
    const declared = declaredNumbers();
    if (declaredBankAccountId(issuer, number, declared, currency) != null) continue;
    const ofCurrency = accountIdsUnderCheckingAccounts().filter((id) => foreignCashCurrencyOf(id) === currency);
    const undeclared = ofCurrency.filter((id) => !declared.some((r) => r.account_id === id));
    if (undeclared.length > 1) continue;
    insNumber.run(undeclared[0] ?? createForeignChecking(number, currency, ofCurrency.length > 0), issuer, number, currency);
  }
}

function createForeignChecking(number: string, currency: string, another: boolean): number {
  const last4 = number.slice(-4);
  return createPanelAccount({
    account: {
      account_type: "foreign_cash",
      currency,
      name: `${FOREIGN_CHECKING.name} ${currency.toUpperCase()}${another ? ` ·${last4}` : ""}`,
      bucket_slug: FOREIGN_CHECKING.bucketSlug,
      category_slug: `${FOREIGN_CHECKING.key}_${currency}${another ? `_${last4}` : ""}`,
      exclude_from_group_totals: false,
    },
  }).account_id;
}
