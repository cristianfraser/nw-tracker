import { describe, expect, it } from "vitest";
import enLocale from "./i18n/locales/en.json";
import esLocale from "./i18n/locales/es.json";
import { payslipPrefillErrorText, regimeSimulationErrorLine, regimeSimulationErrorText } from "./incomeRegimeErrors";

const lookup = (locale: unknown) => (key: string) =>
  key.split(".").reduce<unknown>((o, part) => (o as Record<string, unknown> | undefined)?.[part], locale) as string;

describe("error wording by code", () => {
  const SIMULATION_CODES = ["no_parameters", "no_pension_rate", "no_uf", "unsupported_currency", "no_minimum_wage"] as const;
  const PREFILL_CODES = ["no_base_salary", "line_without_kind", "plan_without_uf"] as const;

  it("words every code in both languages, never the server's message", () => {
    for (const locale of [enLocale, esLocale]) {
      const t = lookup(locale);
      for (const code of SIMULATION_CODES) expect(regimeSimulationErrorText(t, code)).toMatch(/\S/);
      for (const code of PREFILL_CODES) expect(payslipPrefillErrorText(t, code)).toMatch(/\S/);
    }
  });

  it("puts the lead before the reason", () => {
    const t = lookup(esLocale);
    expect(regimeSimulationErrorLine(t, "no_uf")).toBe(`${t("incomeRegime.simulationError")} ${t("incomeRegime.simulationErrors.no_uf")}`);
    expect(regimeSimulationErrorText(t, "no_uf")).not.toBe(regimeSimulationErrorText(t, "no_parameters"));
  });
});
