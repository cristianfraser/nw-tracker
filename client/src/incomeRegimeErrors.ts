import type { PayslipPrefillErrorCode, RegimeSimulationErrorCode } from "nw-tracker-contracts/dto";

/**
 * The wording of the server's typed errors: by code, through i18n, never the server's English
 * `message` (a diagnostic). Typed as records so a code added to the contracts fails to compile here.
 */
const SIMULATION_ERROR_KEYS: Record<RegimeSimulationErrorCode, string> = {
  no_parameters: "incomeRegime.simulationErrors.no_parameters",
  no_pension_rate: "incomeRegime.simulationErrors.no_pension_rate",
  no_uf: "incomeRegime.simulationErrors.no_uf",
  unsupported_currency: "incomeRegime.simulationErrors.unsupported_currency",
  no_minimum_wage: "incomeRegime.simulationErrors.no_minimum_wage",
  no_us_tax_year: "incomeRegime.simulationErrors.no_us_tax_year",
};

const PREFILL_ERROR_KEYS: Record<PayslipPrefillErrorCode, string> = {
  no_base_salary: "incomeRegime.prefillErrors.no_base_salary",
  line_without_kind: "incomeRegime.prefillErrors.line_without_kind",
  plan_without_uf: "incomeRegime.prefillErrors.plan_without_uf",
};

export function regimeSimulationErrorText(t: (key: string) => string, code: RegimeSimulationErrorCode): string {
  return t(SIMULATION_ERROR_KEYS[code]);
}

/** The «The payslip could not be estimated: <reason>» line of a tile or a preview. */
export function regimeSimulationErrorLine(t: (key: string) => string, code: RegimeSimulationErrorCode): string {
  return `${t("incomeRegime.simulationError")} ${regimeSimulationErrorText(t, code)}`;
}

export function payslipPrefillErrorText(t: (key: string) => string, code: PayslipPrefillErrorCode): string {
  return t(PREFILL_ERROR_KEYS[code]);
}
