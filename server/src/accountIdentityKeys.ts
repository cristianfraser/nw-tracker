/**
 * The import keys the app's well-known accounts are created under (`accounts.import_key`). An
 * account's role is read from `account_roles` (`accountRoles.ts`); these keys are only what
 * creates such an account — the demo, a test fixture, an importer's ensure — and what migration
 * 271's triggers seed the role from. A leaf: no imports.
 */

/** The depto property (role `property`). */
export const PROPERTY_ACCOUNT_IMPORT_KEY = "import:excel|key=property";
/** The depto mortgage (role `loan_of` the property, with its lender patterns). */
export const MORTGAGE_ACCOUNT_IMPORT_KEY = "import:excel|key=mortgage";
/**
 * A property's import key. Without `key`, the depto property's (migration 271's pair); with one,
 * `import:property|key=<key>` — migration 299's triggers give it the `property` role. `key` is a
 * stable slug (lowercase letters, digits, `_`), the same the property's loan names.
 */
export function propertyAccountImportKey(key?: string): string {
  if (key === undefined) return PROPERTY_ACCOUNT_IMPORT_KEY;
  return `import:property|key=${requirePropertyKey(key)}`;
}

/**
 * The import key of property `propertyKey`'s loan. Without `propertyKey`, the depto mortgage's;
 * with one, `import:loan|property=<key>` — migration 299's triggers give it `loan_of` the account
 * created under `propertyAccountImportKey(propertyKey)`, whichever comes first.
 */
export function loanAccountImportKey(propertyKey?: string): string {
  if (propertyKey === undefined) return MORTGAGE_ACCOUNT_IMPORT_KEY;
  return `import:loan|property=${requirePropertyKey(propertyKey)}`;
}

function requirePropertyKey(key: string): string {
  if (!/^[a-z0-9_]+$/.test(key)) throw new Error(`property key «${key}»: use lowercase letters, digits and _`);
  return key;
}

/**
 * The term-deposit (DAP) ledger account: the account the principal sits on between its checking
 * round-trips (kind `dap`, `accountProfile.ts`). One per instance.
 */
export const TERM_DEPOSIT_ACCOUNT_IMPORT_KEY = "import:dap|key=dap";

/** The crypto exchange's peso wallet (role `buda_wallet`). */
export const BUDA_ACCOUNT_IMPORT_KEY = "import:buda|key=buda_clp";

/** The exchange's account of each coin, as the installs that hold one have it. */
export const COIN_ACCOUNT_IMPORT_KEYS = { btc: "import:excel|key=bitcoin", eth: "import:excel|key=eth" } as const;

/** The unemployment fund account (AFC), the same one whether the mailed statements or the certificate of contributions create it. */
export const UNEMPLOYMENT_FUND_ACCOUNT_IMPORT_KEY = "import:excel|key=afc";

/** An AFP fund account: one per fund manager and fund (`docs/history/afp-fund-accounts-plan.md`). */
export function afpAccountImportKey(afp: string, fund: string): string {
  return `import:afp|afp=${afp}|fund=${fund}`;
}

/**
 * A US retirement account: a 401(k) or an HSA (a cuota ledger in a fund's units) or a Roth IRA
 * (shares), at a plan `provider` slug. One per kind and provider: `import:us-retirement|kind=<kind>|provider=<slug>`.
 */
export type UsRetirementAccountKind = "us_401k" | "hsa" | "roth_ira";
export function usRetirementAccountImportKey(kind: UsRetirementAccountKind, provider: string): string {
  if (!/^[a-z0-9_]+$/.test(provider)) throw new Error(`US retirement provider «${provider}»: use lowercase letters, digits and _`);
  return `${usRetirementAccountImportKeyPrefix(kind)}provider=${provider}`;
}
/** What every US retirement account of `kind` starts its import key with, whatever its provider. */
export function usRetirementAccountImportKeyPrefix(kind: UsRetirementAccountKind): string {
  return `import:us-retirement|kind=${kind}|`;
}
