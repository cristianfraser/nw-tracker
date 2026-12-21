import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LatestLedgerMovement } from "../../types";
import { DisplayPreferencesProvider } from "../../context/DisplayPreferencesContext";
import { ExpenseLinesUnitScope, type ExpenseRowFlow } from "../credit-card/CreditCardExpenseLinesTable";
import { LedgerMovementRow } from "./LatestMovementsTable";
import styles from "../credit-card/CreditCardExpenseLinesTable.module.css";
import rowStyles from "./LatestMovementsTable.module.css";

function movement(over: Partial<LatestLedgerMovement>): LatestLedgerMovement {
  return {
    key: "movement:1",
    movement_id: 1,
    flow_type: "stock_sell",
    flow_type_name: { key: "stock_sell", currency: null, counter_currency: null },
    flow_kind: "stock_sell",
    from: { id: 1, name: "Synthetic broker", bucket_slug: null },
    to: { id: 2, name: "Synthetic cash", bucket_slug: null },
    amount: { value: 20_000, currency: "clp" },
    counter_amount: null,
    converted: null,
    units_delta: 2,
    name: null,
    ...over,
  };
}

function render(m: LatestLedgerMovement, flow: ExpenseRowFlow): string {
  return renderToStaticMarkup(
    createElement(DisplayPreferencesProvider, {
      children: createElement(ExpenseLinesUnitScope, {
        unit: "clp",
        children: createElement(LedgerMovementRow, { on: "2026-12-20", movement: m, flow }),
      }),
    })
  );
}

describe("LedgerMovementRow", () => {
  it("draws a sale as «from → to» with its type and units, the neutral icon in green and no «+»", () => {
    const html = render(movement({}), { direction: "neutral", credit_kind: null, pays_debt: false, neutral_tone: "in" });
    expect(html).toContain("Synthetic broker → Synthetic cash");
    expect(html).toContain("Venta acciones");
    expect(html).toContain("2026-12-20");
    expect(html).toContain(styles.direction_neutral_in);
    expect(html).toContain(rowStyles.units);
    expect(html).not.toContain(styles.amountSign);
  });

  it("draws a single-leg credit on its own account with «+» and no units, a plain neutral without the green", () => {
    const credit = render(
      movement({ from: null, to: { id: 3, name: "Synthetic fund", bucket_slug: null }, units_delta: null, flow_type: "deposit", flow_kind: "deposit" }),
      { direction: "in", credit_kind: null, pays_debt: false, neutral_tone: null }
    );
    expect(credit).toContain("Synthetic fund");
    expect(credit).not.toContain("→");
    expect(credit).toContain(styles.amountSign);
    expect(credit).not.toContain(rowStyles.units);
    const buy = render(movement({ flow_type: "stock_buy" }), { direction: "neutral", credit_kind: null, pays_debt: false, neutral_tone: null });
    expect(buy).toContain(styles.direction_neutral);
    expect(buy).not.toContain(styles.direction_neutral_in);
  });
});
