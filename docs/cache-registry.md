# Cache registry (F2, 2026-11-07)

One store for every cached aggregation and API payload (`server/src/cacheRegistry.ts`), each key in
a family declared once in `server/src/cacheFamilies.ts`, and one write signal: the change log
(`mark_input_changes`, filled by triggers — `server/src/markInputTriggers.ts`).

## How a write reaches the caches

1. Triggers log every write, in whichever connection made it:
   - **mark rows** (`kind = 'mark'`): a table a historical mark reads, with the account (none = every
     account) and the raw date. The newest trigger spec of the table carries its trim rule
     (`backDays`, `recentDays`, `rateTable`); a source without a spec throws.
   - **write rows** (`kind = 'write'`): any other change of a logged table (an update only when a
     column changes). Tables not logged are machine bookkeeping: `UNLOGGED_TABLES` (`markInputTriggers.ts`).
2. The registry applies the log before any cached read (when this connection wrote, or
   `data_version` says another did), after every API write (`index.ts`, request kinds `api-write`
   and `machine`) and on the warmer's minute poll. Mark rows trim the per-account mark series
   (`markSeriesStore.ts`); then each family drops what read the change, and the warmer is notified.
3. Market writers of this process add a notice (`invalidateMarketDataAggregations`); the live-quote
   poll and the dimming watch publish through `publishLiveInputChange` (client stamp + drop).
4. A value no table holds is a declared input: `dropFamiliesWhenInputChanged` (the flows inputs and
   the live dollar rate the expense lines priced unpaid dollars at).

Inside a transaction the log is applied (a read after a write sees it) but not committed: entries
built inside it are dropped when it ends, and its mark trims replayed (a rollback hands its log ids
out again). A read path that rewrites derived rows runs in `withoutChurn` (`rederivation.ts`): a
savepoint rolled back when the rows come out the same, so it logs nothing.

## Builds that span a gap

A synchronous build is atomic: no write or invalidation can run inside it. Only work that gives the
event loop back (the cache warmer, `dashboardCacheWarmer.ts`; the inputs of a cold home-page request,
`requestInputs.ts`) can see one land between its pieces:

- An async build cached as a promise (the page bundle) is in the store from its start, so a drop in a
  gap takes it whole; the pieces it caches on the way are their own entries, each built atomically.
  No ALS memo (tree index, valuation memo) is held across a gap, or an entry built after it would
  read what the gap changed.
- `warmAggregationInPieces(key, build, refresh)` builds a plain value whose build awaits between
  pieces: nothing is cached meanwhile (a lookup in a gap builds and stores its own, which wins), and
  the value is stored only when no drop happened since it started — every drop path (applied change,
  market notice, live tick, declared input, transaction end, day rollover, full clear) bumps one
  counter. Never inside a transaction.

## Families

Every family drops on any mark row (an account-scoped one only for the named accounts, and the
accounts declared trimmed together — `declareAccountsTrimmedTogether`, the depto ledger).
`valuation` families also drop on a write row of any logged table but `EXPENSE_METADATA_TABLES`;
`any` families on every write row. A family that declares `marketReads` ignores the rows (mark or
write) of the market tables (`MARKET_DATA_TABLES`: prices, splits, rates, fund units, index series,
the proxy basket, the symbol registry) it does not list. The flows inputs list the rate tables
(`fx_daily`, `fx_daily_bid_ask`, `fx_rates`, `eur_daily`, `uf_daily`) and `fund_unit_daily` (a fund
series' currency decides an account's holding), never a price: a new close keeps them, a rate row
drops them whole. They read no state outside the database either, so the historical market notice
leaves them (`historical` blank below); `flowsInputsMarketReads.test.ts` builds them with every
other market table hidden and checks they never read the global sync state. A family that declares
`ignoresTables` likewise ignores the rows of those logged tables: the flows inputs ignore an
import's batch record, the brokers' instrument registry, card promotions, shipments and their
stores and orders, bill rows, dividend notices, receipt items and the AFC's reads, so a write of
one keeps the expense lines (the payloads built on them rebuild without them). It is a deny-list,
so a new table reaches them until shown unread; the same test pins it for any data, not only the
test's: every module whose SQL reads an ignored table must be outside the modules the inputs
import, at any depth.

| family | prefix | reads | scoped | historical | live tick | tx | response |
|---|---|---|---|---|---|---|---|
| history | `hist.` | valuation | | ✓ | keep | bypass | |
| daily_series | `daily.series\|` | valuation | | ✓ | affected | | |
| daily_series_response | `daily.series\|response\|` | any | | ✓ | affected | bypass | ✓ |
| daily_overview | `daily.overview\|` | valuation | | ✓ | affected | | |
| net_worth_ath | `daily.overview\|ath\|` | valuation | | ✓ | affected | | |
| daily_reference_sources | `daily.refsrc\|` | valuation | | ✓ | affected | | |
| depto_ledger | `depto.ledger\|` (`depto.ledger\|rows\|<property id>`, one per property) | valuation | | | keep | | |
| cc_billing_detail | `cc.billing_detail\|` | valuation | ✓ | | affected | | |
| cc_billing_parts | `cc.billing_parts\|` | valuation | ✓ | | keep | | |
| cc_ledger | `cc.ledger\|` | any | | ✓ | affected | bypass | ✓ |
| account_monthly_perf | `account.monthly_perf\|` | valuation | ✓ | ✓ | affected | | |
| group_consolidated_monthly | `group.consolidated_monthly\|` | valuation | | ✓ | affected | bypass | |
| group_closing_by_date | `group.valuation_closing_by_date\|` | valuation | | ✓ | affected | | |
| home_bundle | `dashboard.page_bundle\|` | any | | ✓ | affected | bypass | ✓ |
| account_detail_bundle | `…\|account_detail\|` | any | | ✓ | affected | bypass | ✓ |
| group_responses | `…\|group\|` | any | | ✓ | affected | bypass | ✓ |
| sidebar_nav | `…\|sidebar_nav` | valuation | | ✓ | affected | | |
| dashboard_overview | `…\|overview\|` | valuation | | ✓ | affected | | |
| dashboard_account_rows | `…\|account_row` | valuation | | ✓ | affected | bypass | |
| dashboard_account_rows_list | `…\|account_rows\|` | valuation | | ✓ | affected | bypass | ✓ |
| dashboard_nav | `…\|nav_` | valuation | | ✓ | affected | bypass | ✓ |
| flows_overview | `flows.overview\|` | any | | ✓ | affected | | |
| flows_inputs | `flows.overview.inputs\|` | any (market: rates, fund units) | | | keep (+ live dollar input) | | |
| checking_balance | `checking.balance\|` | valuation | ✓ | | keep | | |

The longest matching prefix decides a key's family; a key in no family throws. The live tier
(`liveTierCached`, per UTC minute) and `dbStateMemo` (database state, cleared by any write of this
connection and by the registry's epoch) sit beside the store.
The history tier holds nothing inside a transaction; `historyOrTransactionMemo` is for a history
memo an import asks for once per line: there it is the transaction's own `dbStateMemo`.

## Adding a cache or a table

- A new cache: add its family to `CACHE_FAMILIES` and a key builder; build through
  `getAggregationCached`. No invalidation call anywhere.
- A new table: a migration adds its write triggers (and, if a historical mark reads it, a mark spec
  with its trim rule); `cacheRegistry.test.ts` fails on a table in neither list.
