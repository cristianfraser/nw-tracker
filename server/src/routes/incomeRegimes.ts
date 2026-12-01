/** Declared income regimes (`incomeRegimes.ts`): list with the current month's simulation, declare, edit, delete, preview. */
import express from "express";
import type { IncomeRegimeSimulateResponse, IncomeRegimesResponse, IncomeRegimeViewDto } from "nw-tracker-contracts/dto";
import { incomeRegimeSchema, incomeRegimeSimulateSchema } from "nw-tracker-contracts/requests/incomeRegimes";
import { chileCalendarTodayYmd } from "../chileDate.js";
import {
  createIncomeRegime,
  deleteIncomeRegime,
  listIncomeRegimes,
  PayslipPrefillError,
  previewIncomeRegimeMonth,
  regimeDisplayName,
  regimeMonthSimulation,
  regimePensionFunds,
  regimePrefillFromLatestPayslip,
  updateIncomeRegime,
  type IncomeRegime,
  type RegimeMonthSimulation,
} from "../incomeRegimes.js";
import { InputError, writeHandler } from "../inputError.js";
import { parseBody } from "./shared.js";

const currentMonth = () => chileCalendarTodayYmd().slice(0, 7);

/** A month's simulation as the routes serve it: all null when the regime pays no salary this month. */
function simulationResponse(sim: RegimeMonthSimulation | null): IncomeRegimeSimulateResponse {
  return sim ?? { simulated: null, expected_on: null, simulation_error: null, us_pays: null };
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

/** A stored regime with its employer's one payslip of the current month (the same on every regime of that payslip). */
function regimeView(regime: IncomeRegime, month = currentMonth()): IncomeRegimeViewDto {
  return { ...regime, display_name: regimeDisplayName(regime), ...simulationResponse(regimeMonthSimulation(regime, regime.id, month)) };
}

function regimeIdFromReq(req: express.Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new InputError("id must be a positive integer");
  return id;
}

export function registerIncomeRegimeRoutes(app: express.Express): void {
  app.get("/api/income/regimes", (_req, res) => {
    const month = currentMonth();
    const body: IncomeRegimesResponse = {
      regimes: listIncomeRegimes().map((r) => regimeView(r, month)),
      ...prefillOrError(),
      pension_funds: regimePensionFunds(),
    };
    res.json(body);
  });

  app.post(
    "/api/income/regimes/simulate",
    writeHandler((req, res) => {
      const { id, ...regime } = parseBody(incomeRegimeSimulateSchema, req);
      res.json(simulationResponse(previewIncomeRegimeMonth(regime, id ?? null, currentMonth())));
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
