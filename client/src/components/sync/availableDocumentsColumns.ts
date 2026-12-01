import type { ImportSyncDocumentAccount } from "../../types";

export type AvailableDocumentsSingleColumn = {
  type: "single";
  accountIndex: number;
  account: ImportSyncDocumentAccount;
};

export type AvailableDocumentsSplitColumn = {
  type: "cc_split";
  accountId: number;
  label: string;
  /** One sub-column per statement currency, in the server's order (the card's billing frame first). */
  slots: { currency: string; index: number }[];
};

export type AvailableDocumentsColumn =
  | AvailableDocumentsSingleColumn
  | AvailableDocumentsSplitColumn;

/** One table column, or one card column with a sub-column per statement currency. */
export function buildAvailableDocumentsColumns(
  accounts: ImportSyncDocumentAccount[]
): AvailableDocumentsColumn[] {
  const cols: AvailableDocumentsColumn[] = [];
  let i = 0;
  while (i < accounts.length) {
    const acc = accounts[i]!;
    let end = i + 1;
    while (
      acc.cc_statement_currency != null &&
      accounts[end]?.account_id === acc.account_id &&
      accounts[end]!.cc_statement_currency != null
    ) {
      end += 1;
    }
    if (end - i > 1) {
      cols.push({
        type: "cc_split",
        accountId: acc.account_id,
        label: acc.label,
        slots: accounts.slice(i, end).map((a, k) => ({ currency: a.cc_statement_currency!, index: i + k })),
      });
      i = end;
      continue;
    }
    cols.push({ type: "single", accountIndex: i, account: acc });
    i += 1;
  }
  return cols;
}

export function availableDocumentsColumnsHaveSplit(
  columns: AvailableDocumentsColumn[]
): boolean {
  return columns.some((c) => c.type === "cc_split");
}
