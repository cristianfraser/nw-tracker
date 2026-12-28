import { db } from "./db.js";
import { type CurrencyCode } from "./rates.js";
import { coreCurrencyCodes } from "./displayUnits.js";
import {
  DEPOSIT_FLOW_KIND_PERSONAL,
  DEPOSIT_FLOW_KIND_TRASPASO,
} from "./depositFlowKind.js";
import { compareFlowRowsForDisplay } from "./brokerageFlowMovement.js";
import type { FlowTypeName } from "nw-tracker-contracts/dto/flowTypeNames";
import { flowTypeSearchText, internalTransferFlowType, type MovementFlowType } from "./movementFlowType.js";
import {
  listAccountMovementsForApi,
  listAccountMovementsForApiBulk,
  type AccountMovementApiRow,
} from "./accountMovementsApi.js";
import {
  listAccountsForGroupTab,
  type GroupTabAccountRow,
} from "./valuationTimeseries.js";
import {
  kindSlugForAccount,
  leafPortfolioGroupSlugByAccountIds,
} from "./portfolioGroupTree.js";
import { linkedAccountsByMovement } from "./handReturnLinks.js";
import { accountNameForId } from "./movementTransfer.js";
import { paginate, type Paginated } from "./pagination.js";
import { checkingMovementKey, checkingSpendingMovementKeys } from "./checkingSpendingMovements.js";
import { transferCounterpartiesByMovementSide } from "./bankTransferNotices.js";
import { checkingMovementDisplayNames, loadDisplayNameContext, type DisplayNameContext } from "./expenseDisplayNames.js";
import { movementDescription } from "./bankRowFacts.js";
import { shownNameFields, shownNameSearchText, textShownName } from "./expenseShownName.js";
import type { ShownName, ShownNameDetail } from "nw-tracker-contracts/dto/flows";

// Mirrors client `isPersonalCapitalFlowType` in `depositFlowKind.ts`
const PERSONAL_FLOW_TYPES = new Set<string>([
  DEPOSIT_FLOW_KIND_PERSONAL,
  DEPOSIT_FLOW_KIND_TRASPASO,
]);

export type FlowsApiRow = AccountMovementApiRow & {
  key: string;
  account_id: number;
  account_name: string;
  /** Portfolio bucket (nav leaf) the account files under; null when it has no tree link. */
  bucket_slug: string | null;
  /**
   * A transfer whose two accounts are both on the page, shown once: the origin's row, with the
   * target's account and bucket beside it (`counterpart_*`), an unsigned amount and a type that
   * names no side (`internalTransferFlowType`). False on every other row.
   */
  internal: boolean;
  /** The account at the other end of a link a person made (`handReturnLinks.ts`): the row is no transfer, so it has no counterpart. */
  linked_account_name: string | null;
  /** The target's bucket on an internal transfer; null otherwise. */
  counterpart_bucket_slug: string | null;
  /**
   * The name the row shows (`withShownNames`); `note` stays the stored text the editors edit. Null
   * when the movement has no note.
   */
  name: ShownName | null;
  /** The stored note behind `name` (the row's tooltip), when it is not the name. */
  name_detail?: ShownNameDetail;
};

/** Dropdown option for the portfolio-bucket filter; label resolution mirrors the sidebar. */
export type FlowsBucketOption = {
  slug: string;
  label: string;
  label_i18n_key: string | null;
};

export type FlowsFilterOptions = {
  years: string[];
  types: { value: string; name: FlowTypeName }[];
  /** Non-empty only for multi-account (group) flows. */
  accounts: { id: number; name: string }[];
  /** Portfolio buckets present in the rows; non-empty only for multi-account (group) flows. */
  buckets: FlowsBucketOption[];
};

export type FlowsPageResponse = Paginated<FlowsApiRow> & {
  filter_options: FlowsFilterOptions;
};

export type FlowsFilters = {
  year?: string;
  type?: string;
  account_id?: number;
  bucket?: string;
  q?: string;
  personal_only?: boolean;
  /** Inclusive YYYY-MM-DD bounds. */
  date_from?: string;
  date_to?: string;
  /**
   * Compared against the rounded |leg| of `amount_currency` (any loaded code, default clp): a row without a
   * leg in that currency never matches an amount filter. `amount_exact` excludes min/max
   * (validated at the route).
   */
  amount_min?: number;
  amount_max?: number;
  amount_exact?: number;
  amount_currency?: CurrencyCode;
};

/**
 * Deepest portfolio-bucket slug per account — the nav leaf the sidebar files it under.
 * Liability accounts are not `portfolio_group_items`; they resolve via their kind to the
 * same `liabilities_*` bucket nodes the Pasivos pages use.
 */
function bucketSlugByAccountIds(ids: readonly number[]): Map<number, string> {
  const out = leafPortfolioGroupSlugByAccountIds(ids);
  for (const id of ids) {
    if (out.has(id)) continue;
    const kind = kindSlugForAccount(id);
    if (kind === "credit_card") out.set(id, "liabilities_credit_card");
    else if (kind === "mortgage") out.set(id, "liabilities_mortgage");
  }
  return out;
}

function bucketFilterOptions(slugs: ReadonlySet<string>): FlowsBucketOption[] {
  if (!slugs.size) return [];
  const list = [...slugs];
  const ph = list.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT slug, label, label_i18n_key FROM portfolio_groups WHERE slug IN (${ph})`)
    .all(...list) as FlowsBucketOption[];
  if (rows.length !== slugs.size) {
    const found = new Set(rows.map((r) => r.slug));
    const missing = list.filter((s) => !found.has(s));
    throw new Error(`flows bucket options: unknown portfolio_groups slugs: ${missing.join(", ")}`);
  }
  return rows.sort((a, b) => a.label.localeCompare(b.label));
}

function assembleFlowRows(
  accountEntries: readonly { account_id: number; name: string; bucket_slug: string | null }[],
  movementsByAccount: Map<number, AccountMovementApiRow[]>
): FlowsApiRow[] {
  return withShownNames(assembleFlowRowsRaw(accountEntries, movementsByAccount));
}

function assembleFlowRowsRaw(
  accountEntries: readonly { account_id: number; name: string; bucket_slug: string | null }[],
  movementsByAccount: Map<number, AccountMovementApiRow[]>
): RawFlowsApiRow[] {
  const onPage = new Map(accountEntries.map((e) => [e.account_id, e]));
  const rows: RawFlowsApiRow[] = [];
  const linked = linkedAccountsByMovement();
  for (const entry of accountEntries) {
    const movements = movementsByAccount.get(entry.account_id) ?? [];
    for (const m of movements) {
      const target = m.to_account_id != null ? onPage.get(m.to_account_id) : undefined;
      const origin = m.from_account_id != null ? onPage.get(m.from_account_id) : undefined;
      if (origin && target) {
        // Both legs are on the page: the movement shows once, from its origin.
        if (m.transfer_direction !== "out") continue;
        const type = internalTransferFlowType(m.flow_type as MovementFlowType, m.currency, m.counter_currency);
        rows.push({
          ...m,
          amount: Math.abs(m.amount),
          ...type,
          key: `movement:${m.id}`,
          account_id: entry.account_id,
          account_name: entry.name,
          bucket_slug: entry.bucket_slug,
          internal: true,
          linked_account_name: null,
          counterpart_bucket_slug: target.bucket_slug,
        });
        continue;
      }
      rows.push({
        ...m,
        key: `${entry.account_id}:movement:${m.id}`,
        account_id: entry.account_id,
        account_name: entry.name,
        bucket_slug: entry.bucket_slug,
        internal: false,
        linked_account_name: [...(linked.get(m.id) ?? [])].map(accountNameForId).join(" + ") || null,
        counterpart_bucket_slug: null,
      });
    }
  }
  rows.sort((a, b) => compareFlowRowsForDisplay(a, b) || a.account_name.localeCompare(b.account_name));
  return rows;
}

type RawFlowsApiRow = Omit<FlowsApiRow, "name" | "name_detail">;

/**
 * Each row's shown name, from what describes it (`movementDescription`), never from its note's keys. What a
 * bank printed, or a movement a transfer mail names, goes through the expense lines' name rule
 * (`checkingMovementDisplayNames`: «Transf a <label>» / «Transf. de <label>», the catalog's name, the
 * bank's text), with that text beside it; a note the user typed is the name as typed — the catalog cleans
 * bank text, not the user's words. A row nothing describes has none: its type and accounts name it.
 */
function withShownNames(rows: RawFlowsApiRow[]): FlowsApiRow[] {
  const counterparties = transferCounterpartiesByMovementSide();
  let ctx: DisplayNameContext | null = null;
  return rows.map((r) => {
    const description = movementDescription(r.id);
    const counterparty =
      counterparties.get(`${r.id}|${r.account_id}`) ??
      (r.counterpart_account_id != null ? counterparties.get(`${r.id}|${r.counterpart_account_id}`) : undefined);
    if (!counterparty && description === "") return { ...r, name: null };
    // A row whose note goes on behind its words (an import key an old importer added) is named by them as typed too.
    if (!counterparty && r.note?.trim().startsWith(description)) return { ...r, name: textShownName(description) }; // convention-ok: whether the shown words are the note's own, no fact read out of it
    ctx ??= loadDisplayNameContext([]);
    const names = checkingMovementDisplayNames(description, r.account_id, counterparty, ctx);
    if (description === "" && names.display_merchant == null) return { ...r, name: null };
    return { ...r, ...shownNameFields({ merchant: description, ...names }, `movement ${r.id}`) };
  });
}

function buildFilterOptions(all: FlowsApiRow[], isMultiAccount: boolean): FlowsFilterOptions {
  const yearsSet = new Set<string>();
  const typesMap = new Map<string, FlowTypeName>(); // flow_type → name
  const accountsMap = new Map<number, string>(); // id → name
  const bucketSlugsSet = new Set<string>();

  for (const r of all) {
    yearsSet.add(r.occurred_on.slice(0, 4));
    // One option per type; rows of a type naming different currencies (deposits in pesos and in
    // dollars) leave the option without them.
    // A provisional fee is a fee: one option for both.
    const name: FlowTypeName = r.flow_type_name.key === "cash_fee_provisional" ? { ...r.flow_type_name, key: "cash_fee" } : r.flow_type_name;
    const seen = typesMap.get(r.flow_type);
    if (seen == null) typesMap.set(r.flow_type, name);
    else if (seen.currency !== name.currency || seen.counter_currency !== name.counter_currency) {
      typesMap.set(r.flow_type, { key: seen.key, currency: null, counter_currency: null });
    }
    if (isMultiAccount) {
      accountsMap.set(r.account_id, r.account_name);
      if (r.bucket_slug != null) bucketSlugsSet.add(r.bucket_slug);
      if (r.internal) {
        accountsMap.set(r.counterpart_account_id!, r.counterpart_account_name ?? "");
        if (r.counterpart_bucket_slug != null) bucketSlugsSet.add(r.counterpart_bucket_slug);
      }
    }
  }

  return {
    years: [...yearsSet].sort((a, b) => b.localeCompare(a)), // newest year first
    // Ordered by the client, once worded in the UI language.
    types: [...typesMap.entries()].map(([value, name]) => ({ value, name })),
    accounts: isMultiAccount
      ? [...accountsMap.entries()]
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name))
      : [],
    buckets: bucketFilterOptions(bucketSlugsSet),
  };
}

export function applyFlowFilters(rows: FlowsApiRow[], filters: FlowsFilters): FlowsApiRow[] {
  return rows.filter((r) => {
    if (filters.year && !r.occurred_on.startsWith(filters.year)) return false;
    if (filters.type && r.flow_type !== filters.type) return false;
    // An internal transfer belongs to both its accounts (and their buckets).
    if (
      filters.account_id != null &&
      r.account_id !== filters.account_id &&
      !(r.internal && r.counterpart_account_id === filters.account_id)
    ) {
      return false;
    }
    if (
      filters.bucket &&
      r.bucket_slug !== filters.bucket &&
      !(r.internal && r.counterpart_bucket_slug === filters.bucket)
    ) {
      return false;
    }
    if (filters.q) {
      const q = filters.q.toLowerCase();
      const haystack = [r.note, r.name ? shownNameSearchText(r.name) : null, r.account_name, r.counterpart_account_name, flowTypeSearchText(r.flow_type_name)]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    if (filters.date_from && r.occurred_on < filters.date_from) return false;
    if (filters.date_to && r.occurred_on > filters.date_to) return false;
    const hasAmountFilter =
      filters.amount_exact != null || filters.amount_min != null || filters.amount_max != null;
    if (hasAmountFilter) {
      const filterCurrency = filters.amount_currency ?? "clp";
      const leg =
        r.currency === filterCurrency
          ? r.amount
          : r.counter_currency === filterCurrency
            ? r.counter_amount
            : null;
      if (leg == null) return false;
      const absAmount = Math.round(Math.abs(leg));
      if (filters.amount_exact != null && absAmount !== Math.round(filters.amount_exact)) return false;
      if (filters.amount_min != null && absAmount < filters.amount_min) return false;
      if (filters.amount_max != null && absAmount > filters.amount_max) return false;
    }
    if (filters.personal_only) {
      if (!PERSONAL_FLOW_TYPES.has(r.flow_type)) return false;
    }
    return true;
  });
}

/**
 * Parses the extended flow filters shared by the group/account flows endpoints (date range +
 * amount filters, added when the flows tables absorbed the global-search controls).
 */
export function parseExtraFlowsFilterParams(
  qp: Record<string, unknown>
): { ok: true; filters: Partial<FlowsFilters> } | { ok: false; error: string } {
  const filters: Partial<FlowsFilters> = {};
  for (const key of ["date_from", "date_to"] as const) {
    const v = qp[key];
    if (v == null || v === "") continue;
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      return { ok: false, error: `${key} must be YYYY-MM-DD` };
    }
    filters[key] = v;
  }
  for (const key of ["amount_min", "amount_max", "amount_exact"] as const) {
    const v = qp[key];
    if (v == null || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: `${key} must be a non-negative number` };
    }
    filters[key] = n;
  }
  if (filters.amount_exact != null && (filters.amount_min != null || filters.amount_max != null)) {
    return { ok: false, error: "amount_exact cannot be combined with amount_min/amount_max" };
  }
  const currencyRaw = qp.amount_currency;
  if (currencyRaw != null && currencyRaw !== "") {
    if (typeof currencyRaw !== "string" || !coreCurrencyCodes().includes(currencyRaw)) {
      return { ok: false, error: "amount_currency must be a loaded currency code" };
    }
    filters.amount_currency = currencyRaw;
  }
  return { ok: true, filters };
}

export type GroupFlowsOptions = {
  /**
   * Leave out the checking movements the Expenses page counts as spending
   * (`checkingSpendingMovementKeys`) — the home «Flujos de patrimonio» table. Filter options
   * describe the remaining rows.
   */
  excludeSpending?: boolean;
};

export function buildGroupFlows(
  groupSlug: string,
  filters: FlowsFilters,
  page: number,
  pageSize: number,
  options: GroupFlowsOptions = {}
): FlowsPageResponse {
  const accountRows: GroupTabAccountRow[] = listAccountsForGroupTab(groupSlug, undefined);
  const bucketByAccount = bucketSlugByAccountIds(accountRows.map((r) => r.account_id));
  const accountEntries = accountRows.map((r) => ({
    account_id: r.account_id,
    name: r.name,
    bucket_slug: bucketByAccount.get(r.account_id) ?? null,
  }));
  const movementsByAccount = listAccountMovementsForApiBulk(
    accountEntries.map((e) => e.account_id)
  );
  let allRows = assembleFlowRows(accountEntries, movementsByAccount);
  if (options.excludeSpending) {
    const spending = checkingSpendingMovementKeys();
    allRows = allRows.filter(
      (r) => r.transfer_direction != null || !spending.has(checkingMovementKey(r.id, r.account_id))
    );
  }
  const filter_options = buildFilterOptions(allRows, true);
  const filtered = applyFlowFilters(allRows, filters);
  return { ...paginate(filtered, page, pageSize), filter_options };
}

/**
 * Every movement of every account, one row each, as the flows table draws them: a transfer once,
 * from its origin, with its target beside it (every account is on this «page»), a single-leg
 * movement on its account. Read by «Últimos movimientos» (`latestMovements.ts`).
 */
export function allAccountsFlowRows(): FlowsApiRow[] {
  const accounts = db.prepare(`SELECT id, name FROM accounts ORDER BY id`).all() as { id: number; name: string }[];
  const ids = accounts.map((a) => a.id);
  const bucketByAccount = bucketSlugByAccountIds(ids);
  const entries = accounts.map((a) => ({ account_id: a.id, name: a.name, bucket_slug: bucketByAccount.get(a.id) ?? null }));
  return assembleFlowRows(entries, listAccountMovementsForApiBulk(ids));
}

function lookupAccountName(accountId: number): string | null {
  const row = db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as
    | { name: string }
    | undefined;
  return row?.name ?? null;
}

/** Every movement of one account as the flows list shows it (display names included); null when there is no such account. */
export function accountFlowRows(accountId: number): FlowsApiRow[] | null {
  const name = lookupAccountName(accountId);
  if (name == null) return null;
  const movements = listAccountMovementsForApi(accountId);
  const bucketByAccount = bucketSlugByAccountIds([accountId]);
  return assembleFlowRows(
    [{ account_id: accountId, name, bucket_slug: bucketByAccount.get(accountId) ?? null }],
    new Map([[accountId, movements]])
  );
}

export function buildAccountFlows(
  accountId: number,
  filters: FlowsFilters,
  page: number,
  pageSize: number
): FlowsPageResponse | null {
  const allRows = accountFlowRows(accountId);
  if (allRows == null) return null;
  const filter_options = buildFilterOptions(allRows, false);
  const filtered = applyFlowFilters(allRows, filters);
  return { ...paginate(filtered, page, pageSize), filter_options };
}
