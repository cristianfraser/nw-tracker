import { describe, expect, it } from "vitest";
import { countTermDeposits } from "./siteTermDeposits.js";

const empty = { CERTIFI: null, CCC: null, SALDO: null, FCALTA: null };
const answer = (output: Record<string, unknown>, code = "00") => ({ METADATA: { STATUS: "0" }, DATA: { INFO: { Codigo: code }, OUTPUT: output } });

describe("countTermDeposits", () => {
  it("counts a row of nulls as no deposit", () => {
    expect(countTermDeposits(answer({ MisDepositos: [empty], DepositosPendientes: [empty], DepositosPorAutorizar: null }))).toEqual({ open: 0, "to collect": 0, "to authorize": 0 });
    expect(countTermDeposits(answer({ MisDepositos: [{ ...empty, CCC: "00350000000000000001" }], DepositosPendientes: [empty], DepositosPorAutorizar: [empty] })).open).toBe(1);
  });

  it("refuses an answer that is not the list", () => {
    expect(() => countTermDeposits(answer({}, "99"))).toThrow(/answered 99/);
    expect(() => countTermDeposits(answer({ MisDepositos: [empty] }))).toThrow(/no DepositosPendientes list/);
  });
});
