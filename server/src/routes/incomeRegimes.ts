/** Declared income regimes (`incomeRegimes.ts`): list with the current month's simulation, declare, edit, delete, preview. */
import express from "express";
import type { IncomeRegimeSimulateResponse, IncomeRegimesResponse, IncomeRegimeViewDto } from "nw-tracker-contracts/dto";
import { incomeRegimeSchema } from "nw-tracker-contracts/requests/incomeRegimes";
import { chileCalendarTodayYmd } from "../chileDate.js";
import {
  createIncomeRegime,
  deleteIncomeRegime,
  expectedPayDay,
  listIncomeRegimes,
  PayslipPrefillError,
  regimePaysMonth,
  regimePensionFunds,
  regimePrefillFromLatestPayslip,
  simulateRegimePayslip,
  updateIncomeRegime,
  validateIncomeRegimeInput,
  type IncomeRegime,
  type IncomeRegimeDraft,
} from "../incomeRegimes.js";
import { InputError, writeHandler } from "../inputError.js";
import { RegimeSimulationError } from "../simulatedPayslip.js";
import { parseBody } from "./shared.js";

/** The current month's simulated payslip and pay day of a regime; both null when it pays no salary this month. */
function currentMonthSimulation(regime: IncomeRegimeDraft): IncomeRegimeSimulateResponse {
  const month = chileCalendarTodayYmd().slice(0, 7);
  if (!regimePaysMonth(regime, month)) return { simulated: null, expected_on: null, simulation_error: null };
  const expectedOn = expectedPayDay(month);
  try {
    return { simulated: simulateRegimePayslip(regime, month), expected_on: expectedOn, simulation_error: null };
  } catch (e) {
    if (!(e instanceof RegimeSimulationError)) throw e;
    return { simulated: null, expected_on: expectedOn, simulation_error: { code: e.code, message: e.message } };
  }
}

/** The newest payslip's values for a new regime, or why it cannot be read as one. */
function prefillOrError(): Pick<IncomeRegimesResponse, "prefill" | "prefill_error"> {
  try {
    return { prefill: regimePrefillFromLatestPayslip(), prefill_error: null };
  } catch (e) {
    if (!(e instanceof PayslipPrefillError)) throw e;
    return { prefill: null, prefill_error: { code: e.code, message: e.message } };
  }
}

function regimeView(regime: IncomeRegime): IncomeRegimeViewDto {
  return { ...regime, ...currentMonthSimulation(regime) };
}

function regimeIdFromReq(req: express.Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new InputError("id must be a positive integer");
  return id;
}

export function registerIncomeRegimeRoutes(app: express.Express): void {
  app.get("/api/income/regimes", (_req, res) => {
    const body: IncomeRegimesResponse = { regimes: listIncomeRegimes().map(regimeView), ...prefillOrError(), pension_funds: regimePensionFunds() };
    res.json(body);
  });

  app.post(
    "/api/income/regimes/simulate",
    writeHandler((req, res) => {
      const draft = validateIncomeRegimeInput(parseBody(incomeRegimeSchema, req));
      res.json(currentMonthSimulation(draft));
    })
  );

  app.post(
    "/api/income/regimes",
    writeHandler((req, res) => {
      res.status(201).json(regimeView(createIncomeRegime(parseBody(incomeRegimeSchema, req))));
    })
  );

  app.put(
    "/api/income/regimes/:id",
    writeHandler((req, res) => {
      const id = regimeIdFromReq(req);
      res.json(regimeView(updateIncomeRegime(id, parseBody(incomeRegimeSchema, req))));
    })
  );

  app.delete(
    "/api/income/regimes/:id",
    writeHandler((req, res) => {
      deleteIncomeRegime(regimeIdFromReq(req));
      res.status(204).end();
    })
  );
}
