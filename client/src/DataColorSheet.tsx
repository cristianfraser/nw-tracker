import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useChartTheme } from "./chartTheme";
import { dataColorStore, setDataColorFamilies, vgaDataColorCss } from "./dataColors";
import { useSidebarNav } from "./queries/hooks";
import { entityColorFamilies } from "./sidebarNavFromApi";

/** The data colours of a theme with `--data-colors: vga16` (`dataColors.ts`); nothing under any other. */
export function DataColorSheet() {
  const { dataColors } = useChartTheme();
  const { data: nav } = useSidebarNav();
  const version = useSyncExternalStore(dataColorStore.subscribe, dataColorStore.version);
  useEffect(() => {
    if (nav) setDataColorFamilies("entities", entityColorFamilies(nav));
  }, [nav]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` stands for the store the sheet reads.
  const css = useMemo(() => (dataColors === "vga16" ? vgaDataColorCss() : null), [dataColors, version]);
  return css ? <style>{css}</style> : null;
}
