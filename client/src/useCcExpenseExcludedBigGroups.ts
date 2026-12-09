import { useCallback, useMemo, useState } from "react";
import { readPref, writePref } from "./usePersistedPref";

const LS_KEY = "nw-tracker.ccExpenseExcludedBigGroups";

function readStoredExcluded(): Set<string> | null {
  const raw = readPref(LS_KEY);
  if (!raw) return null;
  let parsed: unknown;
  try {
    // json-ok: checked to be an array and filtered to strings below
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return new Set(parsed.filter((s): s is string => typeof s === "string" && s.length > 0));
}

function writeStoredExcluded(slugs: ReadonlySet<string>): void {
  writePref(LS_KEY, JSON.stringify([...slugs]));
}

function defaultExcludedForActive(activeSlugs: readonly string[]): Set<string> {
  const stored = readStoredExcluded();
  if (!stored) return new Set(activeSlugs);
  const next = new Set<string>();
  for (const slug of activeSlugs) {
    if (stored.has(slug)) next.add(slug);
  }
  if (next.size === 0 && activeSlugs.length > 0) {
    return new Set(activeSlugs);
  }
  return next;
}

/** Per-group chart exclusion; default excludes all active big groups. */
export function useCcExpenseExcludedBigGroups(activeSlugs: readonly string[]): {
  excludedBigGroups: Set<string>;
  isExcluded: (slug: string) => boolean;
  toggleExcluded: (slug: string) => void;
} {
  const activeKey = useMemo(() => [...activeSlugs].sort().join("|"), [activeSlugs]);
  const [state, setState] = useState(() => ({
    activeKey,
    excluded: defaultExcludedForActive(activeSlugs),
  }));
  // Re-derived in the same render the active groups change (not in an effect): the gastos
  // request is keyed on this set, and a render with the stale set would ask the server twice.
  let current = state;
  if (state.activeKey !== activeKey) {
    current = { activeKey, excluded: defaultExcludedForActive(activeSlugs) };
    setState(current);
  }
  const excluded = current.excluded;

  const persist = useCallback(
    (next: Set<string>) => {
      setState({ activeKey, excluded: next });
      writeStoredExcluded(next);
    },
    [activeKey]
  );

  const isExcluded = useCallback((slug: string) => excluded.has(slug), [excluded]);

  const toggleExcluded = useCallback(
    (slug: string) => {
      const next = new Set(excluded);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      persist(next);
    },
    [excluded, persist]
  );

  return {
    excludedBigGroups: excluded,
    isExcluded,
    toggleExcluded,
  };
}
