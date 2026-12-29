import { useMutation, useQueryClient, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { api } from "../api";
import type * as FlowsReq from "nw-tracker-contracts/requests/flows";
import type { IncomeRegimeBody, IncomeRegimeSimulateBody } from "nw-tracker-contracts/requests/incomeRegimes";
import type { SetShipmentTrackingInput } from "nw-tracker-contracts/requests/shipments";
import type {
  ManualExpenseInput,
  FlowCcExpenseLineRow,
  FlowCcExpenseLineSource,
  AccountDetailBundleResponse,
  CcExpenseBigGroupDto,
  RefundablePurchase,
} from "../types";
import {
  expenseLineMatchesCategoryPatch,
  expenseLineMatchesPurchaseKey,
  expenseLineMatchesPurchaseBigGroupPatch,
} from "../ccExpenseLineBuckets";
import type { DashboardBundle } from "./fetchers";
import { queryKeys, spentLinesModeOfKey } from "./keys";
import { invalidateResources, resources } from "./resources";

/** Any cached payload carrying expense lines (every `GET /api/flows/expenses/lines` selector). */
type WithLines = { lines: FlowCcExpenseLineRow[] };
/** Any cached payload carrying the big-group catalog (the lines lists and the summary). */
type WithBigGroups = { big_groups: CcExpenseBigGroupDto[] };

/** The Expenses page's line lists: lines grouped by spending day (`GET /api/flows/expenses/spent/lines`). */
type WithDayLines = { days: { lines: FlowCcExpenseLineRow[] }[] };

/** Every cached lines list, whatever its unit or selector. */
const LINE_QUERIES: QueryFilters = { queryKey: queryKeys.flowsExpensesLinesAll() };
/** Every cached spent line list (lines by day). */
const SPENT_LINE_QUERIES: QueryFilters = { queryKey: queryKeys.flowsExpensesSpentLinesAll() };
/** Every cached home bundle («Últimos movimientos» draws the same expense rows). */
const HOME_BUNDLE_QUERIES: QueryFilters = { queryKey: queryKeys.dashboardAll() };
/** The caches holding the big-group catalog. */
const BIG_GROUP_CATALOG_QUERIES: readonly QueryFilters[] = [
  LINE_QUERIES,
  SPENT_LINE_QUERIES,
  { queryKey: queryKeys.flowsExpensesSummaryAll() },
];

/** The cached data of a set of queries, to restore on a failed write. */
type QueriesSnapshot = (readonly [readonly unknown[], unknown])[];

/**
 * Cancels every query of `filters`, snapshots them and applies `update` to each that holds data:
 * an optimistic patch reaches every list a line shows in (a month, a facturación, a big group …).
 */
async function patchQueries<T>(
  queryClient: QueryClient,
  filters: readonly QueryFilters[],
  update: (data: T) => T
): Promise<QueriesSnapshot> {
  await Promise.all(filters.map((f) => queryClient.cancelQueries(f)));
  const previous: QueriesSnapshot = filters.flatMap((f) => queryClient.getQueriesData(f));
  setQueries(queryClient, filters, update);
  return previous;
}

function setQueries<T>(queryClient: QueryClient, filters: readonly QueryFilters[], update: (data: T) => T): void {
  for (const f of filters) {
    queryClient.setQueriesData<T>(f, (old) => (old == null ? old : update(old)));
  }
}

/** A change to a list of lines, applied to every cached list whatever its shape. */
type LinesPatch = (lines: FlowCcExpenseLineRow[]) => FlowCcExpenseLineRow[];

const patchFlat = (patch: LinesPatch) => (old: WithLines): WithLines => ({ ...old, lines: patch(old.lines) });
const patchByDay = (patch: LinesPatch) => (old: WithDayLines): WithDayLines => ({
  ...old,
  days: old.days.map((d) => ({ ...d, lines: patch(d.lines) })),
});

/** The home bundle with its expense rows patched; the rest keeps its identity, so only that tile draws again. */
export const patchHomeRows = (patch: LinesPatch) => (old: DashboardBundle): DashboardBundle => {
  const latest = old.latestMovements;
  if (!latest) return old;
  const rows = latest.rows.map((r) => {
    if (r.kind !== "expense") return r;
    const [line] = patch([r.line]);
    if (!line) throw new Error("a line patch dropped its line");
    return line === r.line ? r : { ...r, line };
  });
  return { ...old, latestMovements: { ...latest, rows } };
};

/**
 * An optimistic line patch on every cached list: the flat lists (a facturación, a big group …), the
 * Expenses page's lists by day and the home page's «Últimos movimientos». A patch reads one line at
 * a time, never its neighbours. Returns the snapshot to restore on a failed write.
 */
async function patchLineLists(queryClient: QueryClient, patch: LinesPatch): Promise<QueriesSnapshot> {
  // The query sets are disjoint key prefixes, so their cancel-and-patch steps are independent.
  const [flat, byDay, home] = await Promise.all([
    patchQueries<WithLines>(queryClient, [LINE_QUERIES], patchFlat(patch)),
    patchQueries<WithDayLines>(queryClient, [SPENT_LINE_QUERIES], patchByDay(patch)),
    patchQueries<DashboardBundle>(queryClient, [HOME_BUNDLE_QUERIES], patchHomeRows(patch)),
  ]);
  return [...flat, ...byDay, ...home];
}

/** {@link patchLineLists} without the snapshot (the server's answer applied after the write). */
function setLineLists(queryClient: QueryClient, patch: LinesPatch): void {
  setQueries<WithLines>(queryClient, [LINE_QUERIES], patchFlat(patch));
  setQueries<WithDayLines>(queryClient, [SPENT_LINE_QUERIES], patchByDay(patch));
  setQueries<DashboardBundle>(queryClient, [HOME_BUNDLE_QUERIES], patchHomeRows(patch));
}

/** Every line of every cached list (to find the edited line's anchor). */
function cachedLines(queryClient: QueryClient): FlowCcExpenseLineRow[][] {
  const flat = queryClient.getQueriesData<WithLines>(LINE_QUERIES).flatMap(([, d]) => (d ? [d.lines] : []));
  const byDay = queryClient
    .getQueriesData<WithDayLines>(SPENT_LINE_QUERIES)
    .flatMap(([, d]) => (d ? d.days.map((day) => day.lines) : []));
  const home = queryClient
    .getQueriesData<DashboardBundle>(HOME_BUNDLE_QUERIES)
    .map(([, d]) => (d?.latestMovements?.rows ?? []).flatMap((r) => (r.kind === "expense" ? [r.line] : [])));
  return [...flat, ...byDay, ...home];
}

function restoreQueries(queryClient: QueryClient, previous: QueriesSnapshot | undefined): void {
  for (const [key, data] of previous ?? []) queryClient.setQueryData(key, data);
}

export type PatchCcExpenseLineCategoryVars = {
  lineId: number;
  source: FlowCcExpenseLineSource;
  unique: boolean;
  category_slug?: string;
  clear_category?: boolean;
  /** «Específico»: the rule for the merchant + this link instead of the merchant's general rule. */
  rule_link?: { kind: "receipt" | "app" | "recipient"; key: string } | null;
};

function findCcExpenseCategoryPatchAnchor(
  lines: readonly FlowCcExpenseLineRow[],
  targetLineId: number,
  source: FlowCcExpenseLineSource
): FlowCcExpenseLineRow | undefined {
  return lines.find((ln) => ln.source === source && expenseLineMatchesCategoryPatch(ln, targetLineId));
}

/** The edited line as any cached list holds it (the anchor that names its purchase). */
function findCcExpenseCategoryPatchAnchorInCache(
  queryClient: QueryClient,
  targetLineId: number,
  source: FlowCcExpenseLineSource
): FlowCcExpenseLineRow | undefined {
  for (const lines of cachedLines(queryClient)) {
    const anchor = findCcExpenseCategoryPatchAnchor(lines, targetLineId, source);
    if (anchor) return anchor;
  }
  return undefined;
}

export function applyCcExpenseLineCategoryPatch<T extends WithLines>(
  data: T | undefined,
  vars: PatchCcExpenseLineCategoryVars,
  anchor?: FlowCcExpenseLineRow
): T | undefined {
  if (!data) return data;
  const anchorLine = anchor ?? findCcExpenseCategoryPatchAnchor(data.lines, vars.lineId, vars.source);
  // A change that is neither «Único» nor «Específico» is the vendor's rule: its other lines follow.
  const ruleVendor = vars.unique || vars.rule_link ? undefined : anchorLine?.category_vendor;
  return {
    ...data,
    lines: data.lines.map((ln) => {
      let category_slug = ln.category_slug;
      if (vars.clear_category) category_slug = "unclassified";
      else if (vars.category_slug) category_slug = vars.category_slug;
      if (!expenseLineMatchesCategoryPatch(ln, vars.lineId, anchorLine, vars.source)) {
        const follows = ruleVendor != null && ln.category_by_rule && ln.category_vendor === ruleVendor;
        return follows && category_slug !== ln.category_slug ? { ...ln, category_slug } : ln;
      }
      return { ...ln, category_slug, category_unique: vars.unique };
    }),
  };
}

export function applyCcExpenseLineCategoryPatchFromServer<T extends WithLines>(
  data: T | undefined,
  opts: {
    accountId: number;
    purchaseKey: string;
    category_slug: string;
    unique: boolean;
  }
): T | undefined {
  if (!data) return data;
  return {
    ...data,
    lines: data.lines.map((ln) => {
      if (!expenseLineMatchesPurchaseKey(ln, opts.accountId, opts.purchaseKey)) {
        return ln;
      }
      return {
        ...ln,
        category_slug: opts.category_slug,
        category_unique: opts.unique,
      };
    }),
  };
}

/** A purchase's cuotas changed from one of its rows: by its card line, or a plan's by its id. */
export type LineCuotasPatch = { accountId: number; cuotas_totales: number | null } & ({ lineId: number } | { purchaseId: number });

/**
 * A new cuota count on the rows that show the purchase whole: its price and day stay, so the row
 * reads at once as the server will send it. A row per cuota waits for the server, which splits the
 * price and dates each cuota; so does a one-charge row, unless its list shows purchases whole
 * (`wholePrices`), where converting it keeps it in place.
 */
export function applyLineCuotasPatch(
  lines: FlowCcExpenseLineRow[],
  vars: LineCuotasPatch,
  opts: { wholePrices: boolean }
): FlowCcExpenseLineRow[] {
  const count = vars.cuotas_totales;
  return lines.map((ln) => {
    if (ln.source !== "cc" || ln.account_id !== vars.accountId) return ln;
    if ("lineId" in vars ? ln.statement_line_id !== vars.lineId : ln.installment_purchase_id !== vars.purchaseId) return ln;
    if (ln.line_role === "installment_purchase_total") {
      if (count != null) return { ...ln, nro_cuota_total: count };
      // A plan typed by hand has no card line to go back to.
      if (ln.statement_line_id <= 0) return ln;
      const { installment_purchase_id: _plan, installment_source: _source, ...charge } = ln;
      return {
        ...charge,
        line_role: "purchase",
        installment_flag: 0,
        nro_cuota_current: 0,
        nro_cuota_total: 0,
        installment_total: null,
        can_edit_installment: false,
        can_make_installment: true,
      };
    }
    if (count == null || !opts.wholePrices || ln.can_make_installment !== true) return ln;
    return {
      ...ln,
      line_role: "installment_purchase_total",
      installment_flag: 1,
      nro_cuota_current: null,
      nro_cuota_total: count,
      installment_total: ln.billing_value ?? null,
      installment_source: "manual",
      can_edit_installment: true,
      can_make_installment: false,
      can_edit_pieces: false,
      can_delete: false,
    };
  });
}

/** {@link applyLineCuotasPatch} on every cached list. */
async function patchLineCuotas(queryClient: QueryClient, vars: LineCuotasPatch): Promise<QueriesSnapshot> {
  const patch = (wholePrices: boolean) => (lines: FlowCcExpenseLineRow[]) => applyLineCuotasPatch(lines, vars, { wholePrices });
  const spentLines = (mode: "split" | "total"): QueryFilters => ({
    ...SPENT_LINE_QUERIES,
    predicate: (q) => spentLinesModeOfKey(q.queryKey) === mode,
  });
  const [flat, split, total, home] = await Promise.all([
    patchQueries<WithLines>(queryClient, [LINE_QUERIES], patchFlat(patch(false))),
    patchQueries<WithDayLines>(queryClient, [spentLines("split")], patchByDay(patch(false))),
    patchQueries<WithDayLines>(queryClient, [spentLines("total")], patchByDay(patch(true))),
    patchQueries<DashboardBundle>(queryClient, [HOME_BUNDLE_QUERIES], patchHomeRows(patch(true))),
  ]);
  return [...flat, ...split, ...total, ...home];
}

/** A card write: its account page, the expense lines and the deposits. */
function cardWriteResources(accountId: string | number) {
  return [resources.accountPage(accountId), resources.expenseLines(), resources.deposits()];
}

export function usePatchCcExpenseLineCategoryMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: PatchCcExpenseLineCategoryVars) =>
      api.assignCcExpenseLineCategory(vars.lineId, {
        source: vars.source,
        unique: vars.unique,
        ...(vars.category_slug ? { category_slug: vars.category_slug } : {}),
        ...(vars.clear_category ? { clear_category: true } : {}),
        ...(vars.rule_link ? { rule_link: vars.rule_link } : {}),
      }),
    onMutate: async (vars) => {
      // One anchor for every list: a sibling line of the purchase may sit in a list the edited
      // line is not in.
      const anchor = findCcExpenseCategoryPatchAnchorInCache(queryClient, vars.lineId, vars.source);
      const previous = await patchLineLists(queryClient, (lines) =>
        applyCcExpenseLineCategoryPatch({ lines }, vars, anchor)!.lines
      );
      return { previous, anchor };
    },
    onSuccess: (result, vars, context) => {
      const anchor = context?.anchor;
      setLineLists(queryClient, (lines) => {
        if (anchor && result.purchase_key) {
          return applyCcExpenseLineCategoryPatchFromServer({ lines }, {
            accountId: anchor.account_id,
            purchaseKey: result.purchase_key,
            category_slug: result.category_slug,
            unique: result.unique,
          })!.lines;
        }
        return applyCcExpenseLineCategoryPatch({ lines }, {
          lineId: vars.lineId,
          source: vars.source,
          unique: result.unique,
          category_slug: result.category_slug,
          clear_category: vars.clear_category,
        })!.lines;
      });
    },
    onError: (_err, _vars, context) => {
      restoreQueries(queryClient, context?.previous);
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.expenseLines());
    },
  });
}

export type PatchCcExpensePurchaseNoteVars = {
  account_id: number;
  purchase_key?: string;
  statement_line_id?: number;
  notes: string;
};

export function applyCcExpensePurchaseNotePatch<T extends WithLines>(
  data: T | undefined,
  vars: PatchCcExpensePurchaseNoteVars & { purchase_key: string }
): T | undefined {
  if (!data) return data;
  return {
    ...data,
    lines: data.lines.map((ln) => {
      if (!expenseLineMatchesPurchaseKey(ln, vars.account_id, vars.purchase_key)) {
        return ln;
      }
      return { ...ln, purchase_notes: vars.notes };
    }),
  };
}

export function applyCcPurchaseNotePatchToDetail(
  data: AccountDetailBundleResponse | undefined,
  purchaseKey: string,
  notes: string
): AccountDetailBundleResponse | undefined {
  if (!data) return data;
  const patch = <P extends { expense_purchase_key?: string }>(rows: P[]): P[] =>
    rows.map((p) => (p.expense_purchase_key === purchaseKey ? { ...p, purchase_notes: notes } : p));
  return {
    ...data,
    ccLedger: {
      ...data.ccLedger,
      purchases: patch(data.ccLedger.purchases),
      purchases_completed: patch(data.ccLedger.purchases_completed),
    },
  };
}

export function usePatchCcExpensePurchaseNoteMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: PatchCcExpensePurchaseNoteVars) =>
      api.patchCcExpensePurchaseNote(vars),
    onMutate: async (vars) => {
      const purchaseKey = vars.purchase_key ?? "";
      if (purchaseKey) {
        const previous = await patchLineLists(queryClient, (lines) =>
          applyCcExpensePurchaseNotePatch({ lines }, { ...vars, purchase_key: purchaseKey })!.lines
        );
        return { previous };
      }
      if (vars.statement_line_id != null && vars.statement_line_id > 0) {
        const previous = await patchLineLists(queryClient, (lines) =>
          lines.map((ln) =>
            ln.account_id !== vars.account_id || ln.statement_line_id !== vars.statement_line_id
              ? ln
              : { ...ln, purchase_notes: vars.notes }
          )
        );
        return { previous };
      }
      return { previous: undefined };
    },
    onSuccess: (result) => {
      setLineLists(queryClient, (lines) =>
        applyCcExpensePurchaseNotePatch({ lines }, {
          account_id: result.account_id,
          purchase_key: result.purchase_key,
          notes: result.notes,
        })!.lines
      );
      // The card page's purchase tables show the same note (a plan's `expense_purchase_key`).
      queryClient.setQueriesData<AccountDetailBundleResponse>(
        { queryKey: queryKeys.accountDetailAll(String(result.account_id)) },
        (old) => applyCcPurchaseNotePatchToDetail(old, result.purchase_key, result.notes)
      );
    },
    onSettled: () => {
      // The note is patched in place on the Expenses page; the home bundle («Últimos movimientos») refetches.
      void invalidateResources(queryClient, [{ queryKey: queryKeys.dashboardAll() }]);
    },
    onError: (_err, _vars, context) => {
      restoreQueries(queryClient, context?.previous);
    },
  });
}

/** Alias — category assignment and «Único» share the same PATCH endpoint. */
export function useAssignCcExpenseLineCategory() {
  return usePatchCcExpenseLineCategoryMutation();
}

export type PutCcExpensePurchaseBigGroupVars = {
  purchase_key: string;
  group_slug: string | null;
};

export function applyCcExpensePurchaseBigGroupPatch<T extends WithLines>(
  data: T | undefined,
  vars: PutCcExpensePurchaseBigGroupVars
): T | undefined {
  if (!data) return data;
  return {
    ...data,
    lines: data.lines.map((ln) => {
      if (!expenseLineMatchesPurchaseBigGroupPatch(ln, vars.purchase_key)) {
        return ln;
      }
      return { ...ln, big_group_slug: vars.group_slug };
    }),
  };
}

/** The branch the user picks for a cut merchant name; the server rebuilds the rows' names. */
export function usePostVendorBranchChoiceMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: FlowsReq.VendorBranchChoice) => api.postVendorBranchChoice(vars),
    onSettled: () => {
      void invalidateResources(queryClient, resources.expenseLineRows());
    },
  });
}

export function usePutCcExpensePurchaseBigGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: PutCcExpensePurchaseBigGroupVars) =>
      api.putCcExpensePurchaseBigGroup(vars),
    onMutate: async (vars) => {
      const previous = await patchLineLists(queryClient, (lines) =>
        applyCcExpensePurchaseBigGroupPatch({ lines }, vars)!.lines
      );
      return { previous };
    },
    onSuccess: (result) => {
      setLineLists(queryClient, (lines) =>
        applyCcExpensePurchaseBigGroupPatch({ lines }, {
          purchase_key: result.purchase_key,
          group_slug: result.group_slug,
        })!.lines
      );
    },
    onSettled: () => {
      // The gastos views leave excluded big groups out of the chart and carry each group's
      // usage; the summary lists the active groups: recompute both.
      void invalidateResources(queryClient, resources.expenseBigGroups());
    },
    onError: (_err, _vars, context) => {
      restoreQueries(queryClient, context?.previous);
    },
  });
}

export function useCreateCcExpenseBigGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (label: string) => api.createCcExpenseBigGroup(label),
    onSuccess: (group) => {
      setQueries<WithBigGroups>(queryClient, BIG_GROUP_CATALOG_QUERIES, (old) => {
        if (old.big_groups.some((g) => g.slug === group.slug)) return old;
        return {
          ...old,
          big_groups: [...old.big_groups, group].sort(
            (a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label)
          ),
        };
      });
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.expenseBigGroupCatalog());
    },
  });
}

export function useRenameCcExpenseBigGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vars: { slug: string; label: string }) =>
      api.renameCcExpenseBigGroup(vars.slug, vars.label),
    onMutate: async (vars) => {
      const previous = await patchQueries<WithBigGroups>(queryClient, BIG_GROUP_CATALOG_QUERIES, (old) => ({
        ...old,
        big_groups: old.big_groups.map((g) => (g.slug === vars.slug ? { ...g, label: vars.label } : g)),
      }));
      return { previous };
    },
    onError: (_err, _vars, context) => {
      restoreQueries(queryClient, context?.previous);
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.expenseBigGroupCatalog());
    },
  });
}

export function useDeleteCcExpenseBigGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (slug: string) => api.deleteCcExpenseBigGroup(slug),
    onMutate: async (slug) => {
      const previous = await patchQueries<WithBigGroups & Partial<WithLines>>(
        queryClient,
        BIG_GROUP_CATALOG_QUERIES,
        (old) => ({
          ...old,
          big_groups: old.big_groups.filter((g) => g.slug !== slug),
          ...(old.lines
            ? {
                lines: old.lines.map((ln) =>
                  ln.big_group_slug === slug ? { ...ln, big_group_slug: null } : ln
                ),
              }
            : {}),
        })
      );
      return { previous };
    },
    onError: (_err, _vars, context) => {
      restoreQueries(queryClient, context?.previous);
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.expenseBigGroupCatalog());
    },
  });
}

export function useDeleteCcPurchaseMutation(opts: { accountId: number }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (purchaseId: number) => api.deleteCcPurchase(opts.accountId, purchaseId),
    onMutate: (purchaseId) => patchLineCuotas(queryClient, { accountId: opts.accountId, purchaseId, cuotas_totales: null }),
    onError: (_err, _vars, previous) => restoreQueries(queryClient, previous),
    onSettled: () => {
      void invalidateResources(queryClient, ...cardWriteResources(opts.accountId));
    },
  });
}

/** A manual plan's cuota count, changed from its row. */
export function useUpdateCcPurchaseCuotasMutation(opts: { accountId: number }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ purchaseId, cuotas_totales }: { purchaseId: number; cuotas_totales: number }) =>
      api.updateCcPurchaseCuotas(opts.accountId, purchaseId, cuotas_totales),
    onMutate: (vars) => patchLineCuotas(queryClient, { accountId: opts.accountId, ...vars }),
    onError: (_err, _vars, previous) => restoreQueries(queryClient, previous),
    onSettled: () => {
      void invalidateResources(queryClient, ...cardWriteResources(opts.accountId));
    },
  });
}

export function useDeleteCcStatementLineMutation(opts: { accountId: number }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (lineId: number) => api.deleteCcStatementLine(opts.accountId, lineId),
    onSettled: () => {
      void invalidateResources(queryClient, ...cardWriteResources(opts.accountId));
    },
  });
}

export function useAnnulCcPurchaseMutation(opts: { accountId: number }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ lineId, annulledOn }: { lineId: number; annulledOn: string }) =>
      api.annulCcPurchase(opts.accountId, lineId, annulledOn),
    onSettled: () => {
      void invalidateResources(queryClient, ...cardWriteResources(opts.accountId));
    },
  });
}

export function useUndoCcAnnulledPurchaseMutation(opts: { accountId: number }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (annulId: number) => api.undoCcAnnulledPurchase(opts.accountId, annulId),
    onSettled: () => {
      void invalidateResources(queryClient, ...cardWriteResources(opts.accountId));
    },
  });
}

/** `onError` reports to the row: the instant update can take away the control that asked. */
export function useSetStatementLineCuotasMutation(opts: { accountId: number; onError: (err: Error) => void }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ lineId, cuotas_totales }: { lineId: number; cuotas_totales: number | null }) =>
      api.setStatementLineCuotas(opts.accountId, lineId, cuotas_totales),
    onMutate: (vars) => patchLineCuotas(queryClient, { accountId: opts.accountId, ...vars }),
    onError: (err, _vars, previous) => {
      restoreQueries(queryClient, previous);
      opts.onError(err);
    },
    onSettled: () => {
      void invalidateResources(queryClient, ...cardWriteResources(opts.accountId));
    },
  });
}

export function useAccountImportMutation(opts: { accountId: number | null }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (run: () => Promise<Record<string, unknown>>) => run(),
    onSettled: () => {
      void invalidateResources(
        queryClient,
        ...(opts.accountId === null ? [resources.panelAccounts(), resources.deposits()] : [...cardWriteResources(opts.accountId), resources.accountMovements(opts.accountId)]),
        // A deposit certificate writes the account's rows, is what the tax drafts check the bank's
        // interest against, and ends the condition of its year.
        resources.taxReturn(),
        resources.messageReadState()
      );
    },
  });
}

export function useLinkRealEstateExpenseMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: FlowsReq.RealEstateLinkPut) =>
      api.linkRealEstateExpense(body),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses(), resources.realEstateLinkCandidates());
    },
  });
}

export function useUnmatchRealEstateExpenseMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (expenseEntryId: number) => api.unmatchRealEstateExpense(expenseEntryId),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses(), resources.realEstateLinkCandidates());
    },
  });
}

export function useAssignRealEstatePurchaseMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      purchase_key: string;
      account_slug: import("../types").ExpenseApartmentSlug;
      kind: string;
      bill_month?: string;
    }) => api.assignRealEstatePurchase(body),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses(), resources.realEstateCandidates());
    },
  });
}

export function useCreateRealEstatePlaceMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: FlowsReq.RealEstatePlaceCreate) => api.createRealEstatePlace(body),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses(), resources.sidebarNav(), resources.income());
    },
  });
}

/** A place's DFL-2 declaration (its rent's F22 treatment and the contribuciones halving). */
export function useSetRealEstatePlaceDfl2Mutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { slug: string; dfl2: boolean; dfl2_built_m2: number | null; dfl2_reception_year: number | null }) => {
      const { slug, ...body } = vars;
      return api.setRealEstatePlaceDfl2(slug, body);
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses(), resources.income(), resources.taxReturn());
    },
  });
}

export function useUpdateRealEstateBillMonthMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { expense_entry_id: number; bill_month: string }) =>
      api.updateRealEstateBillMonth(vars.expense_entry_id, { bill_month: vars.bill_month }),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses(), resources.realEstateLinkCandidates());
    },
  });
}

export function useUpdateRealEstateMonthsCoveredMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { expense_entry_id: number; months_covered: number }) =>
      api.updateRealEstateMonthsCovered(vars.expense_entry_id, { months_covered: vars.months_covered }),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses());
    },
  });
}

export function useUpdateRealEstateConsumptionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { expense_entry_id: number; kwh: number | null; m3: number | null }) =>
      api.updateRealEstateConsumption(vars.expense_entry_id, { kwh: vars.kwh, m3: vars.m3 }),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses());
    },
  });
}

export function useDeleteRealEstateExpenseEntryMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (expenseEntryId: number) => api.deleteRealEstateExpenseEntry(expenseEntryId),
    onSettled: () => {
      void invalidateResources(queryClient, resources.realEstateExpenses(), resources.realEstateCandidates());
    },
  });
}

export function usePatchWorkEarningMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { id: number } & FlowsReq.WorkEarningPatch) => {
      const { id, ...body } = vars;
      return api.patchWorkEarning(id, body);
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.income());
    },
  });
}

export function usePatchIncomeMovementMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { movement_id: number } & FlowsReq.IncomeMovementPatch) => {
      const { movement_id, ...body } = vars;
      return api.patchIncomeMovement(movement_id, body);
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.income(), resources.expenseLines(), resources.taxReturn(), resources.outsideDeposits());
    },
  });
}

/** Marks a checking credit as a refund of spending, or (`refund: false`) returns it to income. */
export function useIncomeRefundMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { movement_id: number; refund: boolean }) =>
      vars.refund ? api.markIncomeRefund(vars.movement_id) : api.unmarkIncomeRefund(vars.movement_id),
    onSettled: () => {
      // A refund is a negative line on the Expenses page.
      void invalidateResources(queryClient, resources.income(), resources.expenseLines(), resources.outsideDeposits());
    },
  });
}

export function useForceIncludeIncomeMovementMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (movement_id: number) => api.forceIncludeIncomeMovement(movement_id),
    onSettled: () => {
      void invalidateResources(queryClient, resources.income());
    },
  });
}

export function useRestoreIncomeMovementMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (movement_id: number) => api.restoreIncomeMovement(movement_id),
    onSettled: () => {
      void invalidateResources(queryClient, resources.income());
    },
  });
}

/** Replaces a card or checking line's pieces; the expense lines and gastos views refetch. */
export function useSaveExpenseLinePiecesMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: Parameters<typeof api.putExpenseLinePieces>[0]) => api.putExpenseLinePieces(vars),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.expenseLines(), resources.expenseLinePieces());
    },
  });
}

/** Creates a manual expense (no id) or edits one; the expense lines and gastos views refetch. */
export function useSaveManualExpenseMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { id: number | null; input: ManualExpenseInput }): Promise<void> => {
      if (vars.id == null) await api.createManualExpense(vars.input);
      else await api.updateManualExpense(vars.id, vars.input);
    },
    onSuccess: () => {
      void invalidateResources(queryClient, resources.expenseLines());
    },
  });
}

/** Declares (no id) or edits an income regime; the projection on the flows surfaces refetches. */
export function useSaveIncomeRegimeMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { id: number | null; body: IncomeRegimeBody }): Promise<void> => {
      if (vars.id == null) await api.createIncomeRegime(vars.body);
      else await api.updateIncomeRegime(vars.id, vars.body);
    },
    onSuccess: () => {
      void invalidateResources(queryClient, resources.incomeRegimes());
    },
  });
}

export function useDeleteIncomeRegimeMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteIncomeRegime(id),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.incomeRegimes());
    },
  });
}

/** The live preview: a form's regime as the current month's simulated payslip; nothing is stored. */
export function useSimulateIncomeRegimeMutation() {
  // The simulation is a server-side preview that stores nothing, so there is no cached data to invalidate.
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation
  return useMutation({ mutationFn: (body: IncomeRegimeSimulateBody) => api.simulateIncomeRegime(body) });
}

export function useDeleteManualExpenseMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteManualExpense(id),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.expenseLines());
    },
  });
}

export type LinkCardRefundVars = { account_id: number; line_id: number; purchase: RefundablePurchase };

/** The credit as its purchase's refund, from what the picker already shows of the purchase (its receipt comes later). */
export function applyCardRefundLinkPatch(lines: FlowCcExpenseLineRow[], vars: LinkCardRefundVars): FlowCcExpenseLineRow[] {
  const { line_id, purchase_key, purchase_date, name, category_slug } = vars.purchase;
  return lines.map((ln) => {
    if (ln.source !== "cc" || ln.account_id !== vars.account_id || ln.statement_line_id !== vars.line_id) return ln;
    const { refund_suggestion: _asked, refund_link_broken: _broken, ...credit } = ln;
    const takesCategory = ln.category_slug === "unclassified" && category_slug !== "unclassified";
    return {
      ...credit,
      refund_of: { line_id, purchase_key, purchase_date, manual: true },
      ...(name.kind === "refund_of" ? {} : { name: { kind: "refund_of" as const, purchase: name } }),
      ...(takesCategory ? { category_slug, category_unique: true } : {}),
    };
  });
}

/**
 * A card credit names the purchase it refunds, or names none again: the refund's name, its
 * category (it takes the purchase's while «sin categoría») and every total built on the lines move.
 * `onError` reports to the row: the instant update can take away the control that asked.
 */
export function useLinkCardRefundMutation(opts: { onError: (err: Error) => void }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: LinkCardRefundVars) =>
      api.linkCardRefund({ account_id: vars.account_id, line_id: vars.line_id, purchase_line_id: vars.purchase.line_id }),
    onMutate: (vars) => patchLineLists(queryClient, (lines) => applyCardRefundLinkPatch(lines, vars)),
    onError: (err, _vars, previous) => {
      restoreQueries(queryClient, previous);
      opts.onError(err);
    },
    onSettled: () => {
      void invalidateResources(queryClient, resources.expenseLines());
    },
  });
}

export function useUnlinkCardRefundMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { account_id: number; line_id: number }) => api.unlinkCardRefund(vars.account_id, vars.line_id),
    onSettled: () => {
      void invalidateResources(queryClient, resources.expenseLines());
    },
  });
}

/** The day the person expects a delivery (a hand reading; a later carrier date wins). */
export function useSetShipmentDateMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { id: number; date: string }) => api.setShipmentDate(vars.id, vars.date),
    onSettled: () => {
      void invalidateResources(queryClient, resources.shipments());
    },
  });
}

/** A delivery's carrier and tracking number by hand, and whether the app reads it. */
export function useSetShipmentTrackingMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { id: number; body: SetShipmentTrackingInput }) => api.setShipmentTracking(vars.id, vars.body),
    onSettled: () => {
      void invalidateResources(queryClient, resources.shipments());
    },
  });
}

/** Closes a delivery by hand: «delivered» (today) or «cancelled». A closed shipment never reopens. */
export function useCloseShipmentMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { id: number; action: "delivered" | "cancel" }) =>
      vars.action === "delivered" ? api.markShipmentDelivered(vars.id) : api.cancelShipment(vars.id),
    onSettled: () => {
      void invalidateResources(queryClient, resources.shipments());
    },
  });
}
