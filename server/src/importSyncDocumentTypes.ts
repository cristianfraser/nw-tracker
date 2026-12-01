/** Which documents the import-sync coverage matrix lists, apart from its builders. */

export type ImportSyncDocumentKind =
  | "checking_cartola"
  | "cuenta_vista_cartola"
  | "cc_statement";

/** A card statement column's currency (a lowercase code): one column per currency the card's statements are in. */
export type CcStatementCoverageCurrency = string;

export type ImportSyncDocumentAccount = {
  account_id: number;
  label: string;
  document_kind: ImportSyncDocumentKind;
  /**
   * The column's statement currency: set on every column of a card with statements in several
   * currencies, and on a card's one column when it is not in pesos; a peso-only card's column has none.
   */
  cc_statement_currency?: CcStatementCoverageCurrency;
};
