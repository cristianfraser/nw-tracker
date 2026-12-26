import { describe, expect, it } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server";
import type { CcGroupLaneCardDto, CcGroupLanesResponse, MortgageGroupGlanceDto, MortgageGroupLoanDto, NavTreeNodeDto } from "../../types";
import { emptyCcGroupLanes } from "../../placeholders/ccGroupLanesPlaceholder";
import { mortgageLoansFromNav } from "../../placeholders/mortgageLoansPlaceholder";
import { CreditCardGroupLanes } from "./CreditCardGroupLanes";
import { MortgageLoanList } from "./MortgageLoanList";

function node(partial: Partial<NavTreeNodeDto> & { slug: string }): NavTreeNodeDto {
  return {
    node_id: partial.slug,
    label: partial.slug,
    label_i18n_key: null,
    route_path: "",
    active_prefix: null,
    nav_end: false,
    show_leaf_hyphen: true,
    account_id: null,
    portfolio_group_id: null,
    expense_account_id: null,
    expense_account_slug: null,
    asset_group_slug: null,
    kind_slug: null,
    dashboard_bucket_slug: null,
    investment_glance: false,
    cash_glance: false,
    api_group: null,
    api_subgroup: null,
    color_rgb: null,
    color: null,
    group_kind: "bucket",
    children: [],
    ...partial,
  };
}

function leaf(accountId: number, label: string, color: string, hasLane?: boolean): NavTreeNodeDto {
  return node({
    slug: `liability_account_${accountId}`,
    label,
    account_id: accountId,
    route_path: `/account/${accountId}`,
    color_rgb: color,
    ...(hasLane == null ? {} : { has_cc_lane: hasLane }),
  });
}

const cardGroup = node({
  slug: "liabilities_credit_card",
  children: [
    leaf(901, "Synthetic card A", "10,20,30", true),
    leaf(902, "Synthetic card stopped", "40,50,60", false),
    node({ slug: "nested", children: [leaf(903, "Synthetic card B", "70,80,90", true)] }),
  ],
});

function render(el: ReactElement): string {
  return renderToStaticMarkup(createElement(StaticRouter, { location: "/" }, el));
}

/** The rows of a rendering, split at each row's opening tag. */
function rows(html: string, rowOpen: RegExp): string[] {
  return html.split(rowOpen).slice(1);
}

const B = "\u00a0";
/** An element of any class holding only a blank. */
const blank = (tag: string) => `<${tag}(?: class="[^"]*")?>${B}</${tag}>`;

function laneCard(accountId: number, name: string): CcGroupLaneCardDto {
  return {
    account_id: accountId,
    name,
    color_rgb: "1,2,3",
    billing_currency: "clp",
    owed: [
      { currency: "clp", amount: 120_000 },
      { currency: "usd", amount: 15 },
    ],
    owed_total: 134_000,
    owed_in_unit: null,
    previous: { billing_month: "2031-01", paid: true },
    cuotas_ahead: 0,
    cupo: { used: 134_000, total: 1_000_000, used_share: 0.134 },
    next_payment: null,
    events: [{ kind: "close", iso: "2031-02-20", billing_month: "2031-02", days: 5, share: 0.3, amount: 50_000, estimate: false }],
  } as CcGroupLaneCardDto;
}

describe("the credit-card lanes framed from the nav tree", () => {
  it("frames a row per card leaf the server says has a lane, in the tree's order, figures empty", () => {
    const frame = emptyCcGroupLanes("clp", cardGroup);
    expect(frame.cards.map((c) => [c.account_id, c.name, c.color_rgb])).toEqual([
      [901, "Synthetic card A", "10,20,30"],
      [903, "Synthetic card B", "70,80,90"],
    ]);
    expect(frame.cards.every((c) => c.events.length === 0 && c.owed.length === 0)).toBe(true);
    expect(frame.upcoming_months).toEqual([]);
  });

  it("has no rows while the tree is out", () => {
    expect(emptyCcGroupLanes("clp").cards).toEqual([]);
    expect(emptyCcGroupLanes("clp", null).cards).toEqual([]);
  });

  it("draws each framed card with its name and link, no figure, in the loaded row's structure", () => {
    const frame = emptyCcGroupLanes("clp", cardGroup);
    const framedHtml = render(createElement(CreditCardGroupLanes, { data: frame, loading: true, framed: true }));
    expect(framedHtml).toContain('href="/account/901"');
    expect(framedHtml).toContain("Synthetic card B");
    expect(framedHtml).not.toContain("Synthetic card stopped");
    // Blank, not zeros, dashes or dates.
    expect(framedHtml).not.toMatch(/[0-9]+(?:[.,][0-9]+)?\s*%|\$|—/);

    const loaded: CcGroupLanesResponse = {
      ...frame,
      axis: { start_iso: "2031-02-01", end_iso: "2031-03-15", days: 42, today_share: 0.2, ticks: [] },
      total: { owed: [{ currency: "clp", amount: 268_000 }, { currency: "usd", amount: 30 }], owed_total: 268_000, cuotas_ahead: 0, cupo: { used: 268_000, total: 2_000_000, used_share: 0.134 }, next_payment: null },
      cards: [laneCard(901, "Synthetic card A"), laneCard(903, "Synthetic card B")],
    };
    const loadedHtml = render(createElement(CreditCardGroupLanes, { data: loaded }));
    // Head, total and one row per card, framed and loaded.
    const rowOpen = /role="row"/;
    expect(rows(framedHtml, rowOpen)).toHaveLength(4);
    expect(rows(loadedHtml, rowOpen)).toHaveLength(4);
    // A framed card row holds the loaded row's lines, blank: the name over its sub line, the owed
    // figure over its second line, the cupo line, and the lane's box (rail and tick strip; its
    // height is fixed in CSS). The browser check measured the heights (same at 375, 700, 1280 px).
    for (const row of rows(framedHtml, rowOpen).slice(2)) {
      expect(row).toMatch(new RegExp(`</a>${blank("span")}</span>`));
      expect(row).toMatch(new RegExp(`${blank("b")}${blank("span")}</span>`));
      expect(row).toMatch(/<div class="[^"]*lane[^"]*"><div class="[^"]*rail[^"]*"><\/div><div class="[^"]*laneTicks[^"]*" aria-hidden="true"><\/div><\/div>/);
    }
  });
});

describe("the mortgage loan list framed from the nav tree", () => {
  const mortgageGroup = node({
    slug: "liabilities_mortgage",
    children: [leaf(911, "Synthetic loan A", "1,1,1"), leaf(912, "Synthetic loan B", "2,2,2")],
  });

  it("frames a row per loan leaf with its name, colour and link, in the tree's order", () => {
    expect(mortgageLoansFromNav(mortgageGroup)).toEqual([
      { account_id: 911, name: "Synthetic loan A", color_rgb: "1,1,1" },
      { account_id: 912, name: "Synthetic loan B", color_rgb: "2,2,2" },
    ]);
    expect(mortgageLoansFromNav(undefined)).toEqual([]);
  });

  it("draws the framed rows (and the total row with several) in the loaded rows' structure, figures blank", () => {
    const framedHtml = render(createElement(MortgageLoanList, { glance: undefined, framedLoans: mortgageLoansFromNav(mortgageGroup) }));
    expect(framedHtml).toContain('href="/account/912"');
    expect(framedHtml).not.toMatch(/\$|UF|—|[0-9]{4}-[0-9]{2}/);

    const loan = (id: number, name: string): MortgageGroupLoanDto => ({
      account_id: id,
      name,
      color_rgb: "1,1,1",
      loan_currency: "uf",
      payment_currency: "clp",
      balance_loan: 3000,
      balance: 110_000_000,
      original_loan: 4000,
      paid_loan: 1000,
      paid_share: 0.25,
      next: { date: "2031-03-05", min_loan: 20, max_loan: null, min: 750_000 },
      annual_rate: 0.04,
      payoff: { date: "2045-01-05", cuotas: 167 },
      paid_off_on: null,
    });
    const glance = {
      unit: "clp",
      loans: [loan(911, "Synthetic loan A"), loan(912, "Synthetic loan B")],
      loans_without_ledger: [],
      total: { balance: 220_000_000, paid_share: 0.25, next_min: 1_500_000 },
    } as unknown as MortgageGroupGlanceDto;
    const loadedHtml = render(createElement(MortgageLoanList, { glance }));
    // Same rows: the head, the two loans and the total row.
    expect(rows(framedHtml, /<li /)).toHaveLength(rows(loadedHtml, /<li /).length);
    // Each framed figure keeps its loaded lines: balance, next cuota and payoff a value over a sub
    // line, the paid cell its bar's track over a sub line, the rate one line.
    const loanRow = rows(framedHtml, /<li /)[1]!;
    expect(loanRow.split(new RegExp(`>${B}${blank("span")}</span>`))).toHaveLength(4);
    expect(loanRow).toMatch(new RegExp(`<div class="[^"]*bar[^"]*"></div>${blank("span")}</span>`));
  });
});
