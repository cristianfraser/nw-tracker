import { useEffect, useState, type ReactNode } from "react";
import { useChartEntrance } from "./chartEntrance";
import { useStableChartInputs } from "./stableChartInputs";

/**
 * The stable inputs and the entrance of one chart (`useStableChartInputs`, `useChartEntrance`):
 * the inputs need the entrance's phase (series do not animate under the wipe), the entrance needs
 * to know when the inputs carry real values. The phase is state, so one render reads the phase
 * set by the previous one.
 */
export function useChartEntranceInputs<D>(
  rawData: D,
  rawChildren: ReactNode,
  animationKey: string | null | undefined,
  entranceMs: number
) {
  const [hasValues, setHasValues] = useState(false);
  const entrance = useChartEntrance(hasValues, entranceMs);
  const inputs = useStableChartInputs(rawData, rawChildren, animationKey, { phase: entrance.phase, ms: entranceMs });
  useEffect(() => {
    setHasValues(inputs.hasValues);
  }, [inputs.hasValues]);
  return { data: inputs.data, children: inputs.children, entrance };
}
