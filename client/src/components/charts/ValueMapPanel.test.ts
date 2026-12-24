import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server";
import { DisplayPreferencesProvider } from "../../context/DisplayPreferencesContext";
import i18n from "../../i18n";
import { StableNavigateProvider } from "../../stableNavigate";
import type { NavValueMapColorBounds, NavValueMapNodeDto } from "../../types";
import { ValueMapPanel, valueMapView } from "./ValueMapPanel";
import { valueMapEmptyMessageKey } from "./ValueTreemap";

/**
 * The map panel's states for a net worth above, at and below zero. The map is one rendering at
 * every width (a measured box, no desktop / phone twin), so one render covers both.
 */
const BOUNDS: NavValueMapColorBounds = { day: 0.03, month: 0.08, year: 0.25 };
const NONE = { day: null, month: null, year: null };

function node(partial: Partial<NavValueMapNodeDto> & { slug: string }): NavValueMapNodeDto {
  return {
    kind: "group",
    account_id: null,
    label: partial.slug,
    label_i18n_key: null,
    route_path: `/${partial.slug}`,
    value: 0,
    pct: NONE,
    pl: NONE,
    frame: false,
    ...partial,
  };
}

const brokerage = node({ slug: "brokerage", value: 300 });
const cards = node({ kind: "debt", slug: "debt_linked_cards", label: "Synthetic cards", value: -900 });
const positive = node({ slug: "net_worth", frame: true, value: 300, children: [brokerage] });
/** Cash above the cards: the bucket is what is left, holdings and the debt inside. */
const cashAboveCards = node({
  slug: "net_worth",
  frame: true,
  value: 400,
  children: [node({ slug: "cash", frame: true, value: 400, children: [node({ slug: "savings", value: 1300 }), cards] })],
});
/** Debts above the holdings: the map is what is owed. */
const netDebt = node({
  slug: "net_worth",
  frame: true,
  value: -600,
  children: [node({ slug: "cash", frame: true, value: -600, children: [cards] })],
});
const exactlyZero = node({ slug: "net_worth", frame: true, value: 0, children: [], empty: "nets_to_zero" });
const nothingValued = node({ slug: "net_worth", frame: true, value: null, children: [], empty: "no_value" });

function render(valueMap: NavValueMapNodeDto | undefined, loading = false): string {
  const view = valueMapView(valueMap, valueMap ? BOUNDS : undefined, "net_worth", "clp");
  return renderToStaticMarkup(
    createElement(
      StaticRouter,
      { location: "/" },
      createElement(
        DisplayPreferencesProvider,
        null,
        createElement(
          StableNavigateProvider,
          null,
          createElement(ValueMapPanel, { title: "Synthetic map", surfaceId: "test.map", ...view, loading })
        )
      )
    )
  );
}

describe("valueMapView", () => {
  it("picks the page's subtree when there is something to draw, whatever the root is worth", () => {
    expect(valueMapView(positive, BOUNDS, "net_worth", "clp")).toEqual({ root: positive, bounds: BOUNDS, empty: null, unit: "clp" });
    expect(valueMapView(netDebt, BOUNDS, "net_worth", "usd")).toMatchObject({ root: netDebt, empty: null });
  });

  it("carries the server's reason when the page's group has nothing to draw", () => {
    expect(valueMapView(exactlyZero, BOUNDS, "net_worth", "clp")).toEqual({ root: null, bounds: null, empty: "nets_to_zero", unit: "clp" });
    expect(valueMapView(nothingValued, BOUNDS, "net_worth", "clp").empty).toBe("no_value");
  });

  it("states no reason while no payload is in, or for a page the payload has no node for", () => {
    expect(valueMapView(undefined, undefined, "net_worth", "clp")).toEqual({ root: null, bounds: null, empty: null, unit: "clp" });
    expect(valueMapView(exactlyZero, BOUNDS, "brokerage", "clp").empty).toBeNull();
  });
});

describe("the map panel", () => {
  const languageBefore = i18n.language;
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });
  afterAll(async () => {
    await i18n.changeLanguage(languageBefore);
  });

  const notPositive = () => i18n.t("valueMap.emptyNetsToZero");
  const noHoldings = () => i18n.t("valueMap.empty");

  it("has its own line for each reason, in both languages", () => {
    expect(valueMapEmptyMessageKey("nets_to_zero")).toBe("valueMap.emptyNetsToZero");
    expect(valueMapEmptyMessageKey("no_value")).toBe("valueMap.empty");
    expect(valueMapEmptyMessageKey(null)).toBe("valueMap.empty");
    for (const lng of ["en", "es"]) {
      for (const key of ["valueMap.emptyNetsToZero", "valueMap.empty", "valueMap.linkedCards"]) expect(i18n.exists(key, { lng })).toBe(true);
    }
  });

  it("draws the map's box, with no message, for a positive net worth, for cash above the cards and for a net debt", () => {
    for (const map of [positive, cashAboveCards, netDebt]) {
      const html = render(map);
      expect(html).toContain("value-treemap");
      expect(html).not.toContain(notPositive());
      expect(html).not.toContain(noHoldings());
    }
  });

  it("says that what is held and owed cancel out when the group is worth exactly zero", () => {
    const html = render(exactlyZero);
    expect(html).toContain(notPositive());
    expect(html).toContain("Synthetic map");
    expect(html).not.toContain("value-treemap");
  });

  it("says there are no holdings when no account has a value", () => {
    const html = render(nothingValued);
    expect(html).toContain(noHoldings());
    expect(html).not.toContain(notPositive());
  });

  it("shows no message while loading: the empty box stands in", () => {
    for (const map of [undefined, exactlyZero]) {
      const html = render(map, true);
      expect(html).toContain("value-treemap");
      expect(html).not.toContain(notPositive());
      expect(html).not.toContain(noHoldings());
    }
  });
});
