import { describe, expect, it } from "vitest";
import { cartolaImportOrder } from "./checkingCartolaImportOrder.js";

const c = (period_month: string, saldo_inicial_clp: number | null, saldo_final_clp: number | null) => ({
  cartola: { period_month, saldo_inicial_clp, saldo_final_clp },
});
const months = (list: ReturnType<typeof c>[], onFile: string | null = null) => cartolaImportOrder(list, onFile).map((x) => x.cartola.period_month);

describe("cartolaImportOrder", () => {
  it("starts an empty account at the months that reach the newest one, then goes back from the hole", () => {
    const list = [c("2030-07", 60, 70), c("2030-01", 0, 10), c("2030-02", 10, 20), c("2030-03", 20, 30), c("2030-06", 50, 60)];
    expect(months(list)).toEqual(["2030-06", "2030-07", "2030-03", "2030-02", "2030-01"]);
  });

  it("leaves out only the months of a hole the balances close again", () => {
    const list = [c("2030-01", 0, 7), c("2030-02", 7, 0), c("2030-04", 40, 0), c("2030-05", 0, 0), c("2030-06", 0, 9)];
    expect(months(list)).toEqual(["2030-01", "2030-02", "2030-05", "2030-06", "2030-04"]);
  });

  it("follows through a balance the cartola does not print", () => {
    expect(months([c("2030-01", 0, null), c("2030-02", null, 5), c("2030-03", 5, 6)])).toEqual(["2030-01", "2030-02", "2030-03"]);
  });

  it("extends a history on file forwards oldest first and backwards newest first", () => {
    const list = [c("2030-01", 0, 1), c("2030-02", 1, 2), c("2030-06", 5, 6), c("2030-05", 4, 5)];
    expect(months(list, "2030-03")).toEqual(["2030-05", "2030-06", "2030-02", "2030-01"]);
  });
});
