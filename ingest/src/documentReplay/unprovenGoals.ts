import { z } from "zod";

/** The goals Fintual's certificate states and whose serie or rows it could not settle, as the replay's problem. `open`: the summary's `open_conditions`, a count per family. */
export function unprovenGoalProblems(open: unknown): string[] {
  const n = z.record(z.string(), z.number()).parse(open)["fintual-certificado"];
  return n === undefined ? [] : [`Fintual's certificate: ${n} goal(s) it could not prove or rows it could not place`];
}
