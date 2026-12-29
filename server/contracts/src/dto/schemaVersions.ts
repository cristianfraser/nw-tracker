/**
 * `schema_version` the server stamps on the payloads the client once kept in localStorage
 * (docs/untangle-plan.md F8). The client no longer stores any payload (the boot sweep
 * `sweepRetiredStorage` deletes the old `nw:cache:*` keys), so nothing reads these versions to
 * accept or drop a copy; they remain the payloads' declared shape version.
 */
export const DTO_SCHEMA_VERSIONS = {
  /**
   * The card strip: `GET /api/dashboard/nav-snapshot`, nav-context and the page bundle's `dash`,
   * which the client folds into one stored snapshot. History before the shared helper: v5 added
   * `card_metrics_by_slug`, v6 the liabilities entries, v7 the day variant, v8 dropped
   * `title_delta`, v9 added `row_pct`, v10 the value map, v11 tree membership, v12 the holding
   * tiles, v13 `parent_pct` and the liquidated rows, v14 dropped v13 entries without
   * `parent_pct`, v15 added the server `value`, v16 compounded daily % with `on_deposits_*`, v17
   * the account rows' `nav_label`, `has_period_returns` and `loan_account_id`, v18 Retirement by
   * country (Chile / US slugs), v19 dropped `nav_label` (a card line's label is the row's `name`), v20
   * one value per field in the payload's `unit` (no `_clp` / `_usd` pairs), v21 the chart shape's lines
   * carry `name_i18n_key` and a milestone's `level_amount`.
   */
  nav_strip: 21,
  /**
   * `GET /api/meta/sidebar-nav`: v5 `chart_coverage`, v6 `member_account_ids`, v7 Retirement by
   * country, v8 `investment_glance` on every node, v9 no `chart_coverage` (the Liabilities page
   * always draws the coverage chart), v10 `cash_glance` on every node, v11 `has_cc_lane` on the
   * credit-card leaves, v12 the grouped chart's «Others (n)» band (`chart_buckets` lines carry
   * `name_i18n_params` and `member_names`), v13 `inactive_account_children` on group nodes.
   */
  sidebar_nav: 13,
  /**
   * The page bundle's `upcoming_payments` («Upcoming»); v7: bills as money values (`amount`, `total`, the card's `billed`);
   * v8: a mortgage cuota is one figure (its usual pace), its minimum and maximum in `bounds` (no `amount_max`);
   * v9: a month's `total` is the display unit's figure (no `total_in_unit`);
   * v10: each month carries `incoming` (pending arrivals, the expected salary: calendar events);
   * v11: each month's `order` draws payments and money coming in as one list, by day;
   * v12: each month carries `notes` (card closes, deliveries: calendar events), in `order` too;
   * v13: calendar events carry `date_to` and `ongoing` (a delivery's range left its detail);
   * v14: `timeline`, the ruler over the lists' two months (ticks and range lanes).
   * v15: the ruler's `holidays`; a lane's `name_at` replaces `name_in_bar` / `end_label`.
   * v16: a ruler holiday is a day with `calendars` (Chile, NYSE, US banks), not one `key`.
   * v17: `undated`, the open deliveries nobody dated yet (no longer on today in the current month).
   * v18: a lane's name always sits in its bar, clipped (no `name_at`).
   * v19: the ruler's `list_months`, how many months the tile lists (every month the ruler reaches).
   * v20: a delivery's detail carries what the carrier says (`stage`, `last_event`, `stale`).
   * v21: a delivery's detail carries its `tracking` (carrier, printed carrier, number, enabled).
   * v22: and the tracking's `page` (the carrier's or 17TRACK's page for the number).
   * v23: the ruler's `extended`, the same window with more days.
   * v24: a mortgage cuota's `amount` may be null (its loan lacks data), and with it the month's `total`.
   */
  upcoming_payments: 24,
  /**
   * The page bundle's `latest_movements` («Últimos movimientos»: expense lines and income, by the
   * day each happened); v2: rows carry `amount` (native currency) + `values` per unit; v3: `values`
   * replaced by `converted` in the requested unit (and an expense line's `value_clp`); v4: expense
   * and income rows carry the server's one shown `name` (`ShownName`) in place of the merchant fields;
   * v5: expense rows drop `period_month`, `counts_toward_gastos` and `month_modal_sections`, and a card
   * credit may carry `refund_suggestion`, `refund_link_broken`, `can_link_refund` and `refund_of.manual`; v6: a financed
   * purchase's «Por cuota» slice may carry `billing_account_id` (the financing card); v10: a card line
   * converted to cuotas is its plan's «Total» row (the line's id and text, the plan's key and count), and
   * rows carry `can_annul`; v11: `movement` rows (every ledger movement no other row lists: trades,
   * dividends, pension credits, transfers between own accounts) and `neutral_tone` on every row;
   * v12: a `movement` row's `flow_type_label` (Spanish text) gives way to `flow_type_name`, worded by the client;
   * v13: a `movement` row carries its details panel's figures (`counter_units_delta`, `unit_price`, `rate`);
   * v14: a linked refund carries `refund_purchases` and may carry `category_from_purchase` or, filed outside spending, `refund_links_paused`; its purchase `refunded`.
   */
  latest_movements: 14,
  /** `GET /api/flows/overview` (the home «Flujos» periods store its `recent` block); v2 adds `cash_fx`; v3: `deposits_pre_tax` gives way to `contributions_outside_payslip`, the payslips' savings deductions counted in income and deposits; v4: `closed` gives way to `recent` (the month in progress and the twelve ending with it), rows carry `projected_*` / `expected_*` and the payload `income_projection` (a declared income regime's expected salary of the month in progress); v5: a projected salary states its `jurisdiction` and `currency`, a US regime's pays are one entry each, and `days_paid` / `segments` are null on them; v6: an `income_projection` salary and error carry `display_name` (the regime's short name, else its legal name); v7: a projected salary carries `received` (the credit that paid its net: movement, day, its own amount) or null; v8: `recent.last_12_months` gives way to `recent.trailing` (the 1, 3, 6 and 12-month windows); v9: rows carry `refunds_moved`. */
  flows_overview: 9,
  /** `GET /api/calendar` (what is coming up, by date: `dto/calendar.ts`); v2: `delivery` events (shipments) with their `delivery` detail; v3: a salary's `days_paid` is null on a US regime's pay, each pay its own event; v8: status `done` (a delivery delivered, a card close, a salary or an arrival that landed, on its day in the month in progress), a delivery's `delivered` status, source `payslip`, `landed_without_movement`; v9: events carry `date_to` and `ongoing` (a delivery's range left its detail), `promotion` events, months carry `ranges` and days `range_keys`; v10: a day carries `holidays` (one per calendar) in place of `holiday`, and there is no `holiday` event kind; v11: `undated`, the open deliveries nobody dated yet (no longer on today); v12: a delivery's detail carries what the carrier says (`stage`, `last_event`, `stale`); v13: and its `tracking`; v14: the tracking's `page`; v15: a payment's `amount` and with it an `out_total` may be null. */
  calendar: 15,
} as const;

export type DtoSchemaVersionName = keyof typeof DTO_SCHEMA_VERSIONS;
