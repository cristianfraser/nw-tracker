# Group unit price — plan and outcome

Status: **built and committed** (42dc11e27, 2026-12-04). Goal: next to each value in the glance table, the
price of one unit of what the row holds — for accounts and for groups («Acciones», «SOXX», «APV»).

## What was built

- `GroupGlanceRowDto.unit_price: { native: Money | null; in_unit: Money } | null`
  (`server/contracts/src/dto/groups.ts`), built by `unitPriceOf` in `server/src/groupGlance.ts` for
  account, group and total rows.
  - `in_unit`: the value in the display unit ÷ Σ units, so it matches the value beside it (same
    bid / ask side and live rule as `accountTodayValue`).
  - `native`: the unit-weighted average quote price, in the currency every member quotes in; null
    when the members quote in several currencies.
- A row has a price when every held, counted account under it holds the same kind of unit (shares,
  cuotas or coins) with a quantity above zero. Null for a cash glance, the linked-cards and
  liquidated rows, any held member with no units (cash, a book mark, an option) and two kinds of
  unit (a stock beside a caja, a managed portfolio). A missing unit price for a held account
  throws.
- Groups mixing currencies (USD and EUR ETFs) get the average in the display unit only.
- Client (`GroupGlance.tsx`): the native price is a muted line under the name; the «hoy» cell
  shows the display-unit price only when it differs from the native one (or there is no native).
- Test: `server/src/groupGlance.test.ts` («prices one unit…»): two-stock average, stock + caja
  null, cash null, dollars.

## Decisions taken

- A group is not «one instrument» (the user's SOXX holds SOXX and SOXQ): the group price is the
  unit-weighted average, `value ÷ Σ units`.
- Native currency shown first; the display-unit figure beside it only when different.
- **No index.** A base-100 index compounds the group's daily returns from a base date; a group has
  no returns before it first held something, so a fixed portfolio-start base gives the same number
  as the first held day: `100 × (1 + total)`, the `total` cell. A base inside the history equals a
  period % cell. The Rendimiento sparkline already draws the chained return over time. Dropped.
- `Σ member_weight × member_value` is not used (a weighted average of position sizes).

## Open items

- Loading frame: the pending rows (built from the nav tree's `glance_rows`) do not reserve the
  price line. The «hoy» cell with a price is three lines, the period cells' height, so no shift is
  expected; verify on a cold load, or reserve the line.
- Wide-layout check (only the card layout was viewed), pesos and dollars, a group opened and closed.
- The dot and caret centre against a two-line name cell; design pass later.
- Document the rule in `.claude/rules/client-ui.md` («The group page's table»).
- `.claude/launch.json` is tracked and was rewritten whole (reformatted, plus `server-soxx` /
  `client-soxx` on 3733 / 5733): revert it or keep only the two entries before any commit.
- `server/data/nw-tracker.soxx-preview.db` (gitignored) holds the demo SOXX group used for the preview.
- `npm run typecheck` at the root and `cd server && npm run test` before a commit; no commit
  without a go.
