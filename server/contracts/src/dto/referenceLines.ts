import type { ChartReferenceSurface } from "../requests/referenceLines.js";

export type ChartReferenceLevelDto = { amount: number; currency: string };

/** `GET /api/dashboard/reference-lines`: the app's own milestones and the added lines of a chart. */
export type ChartReferenceLinesResponse = {
  surface: ChartReferenceSurface;
  defaults: ChartReferenceLevelDto[];
  custom: (ChartReferenceLevelDto & { id: number })[];
};
