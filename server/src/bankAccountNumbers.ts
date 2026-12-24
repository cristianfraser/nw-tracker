/**
 * Which peso account a bank statement is of, by the account number it prints
 * (`bank_account_numbers`). A number no account declares takes the account of its product that
 * declares none — one created before its number was known — and otherwise creates its own: two
 * cuentas vista are two accounts. So no account number has to be declared by hand.
 */
import { normalizeAccountNumber, type BankAccountStatementsPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import { createImportedAccount } from "./importedAccounts.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { kindSlugForAccount } from "./portfolioGroupTree.js";

type NumberedAccount = BankAccountStatementsPayload["account"] & { number: string };

const PRODUCTS = {
  checking: { kind: "cuenta_corriente", assetGroupSlug: "cash_eqs__cuenta_corriente", name: "Cuenta corriente" },
  demand_deposit: { kind: "cuenta_vista", assetGroupSlug: "cash_eqs__cuenta_vista", name: "Cuenta vista" },
} as const;

type DeclaredNumber = { account_id: number; issuer: string; number: string; currency: string };

const declaredNumbers = (): DeclaredNumber[] =>
  db.prepare(`SELECT account_id, issuer, number, currency FROM bank_account_numbers`).all() as DeclaredNumber[];

/** The peso account that declares `number`, or null. */
export function declaredBankAccountId(issuer: string, number: string, declared = declaredNumbers()): number | null {
  const named = declared.filter(
    (r) => r.issuer === issuer && r.currency === HOME_CURRENCY && normalizeAccountNumber(r.number) === normalizeAccountNumber(number)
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
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, ?, ?, ?)`).run(accountId, issuer, number, HOME_CURRENCY);
  return accountId;
}
