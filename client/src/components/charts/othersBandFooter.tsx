import type { ReactNode } from "react";
import i18n from "../../i18n";

/** How many folded names the tooltip lists before «and N more». */
const MAX_LISTED_MEMBERS = 8;

type BandLine = {
  name: string;
  name_i18n_key?: string | null;
  name_i18n_params?: Record<string, string>;
  member_names?: string[];
};

/**
 * The tooltip footer of a chart that stacks a grouped «Others (n)» band (the bands past the
 * page's band budget, server-folded): the band's name and the names it holds, heaviest first.
 * Null when no line is such a band. Translated at render.
 */
export function othersBandFooter(lines: readonly BandLine[]): ReactNode {
  const bands = lines.filter((l) => l.member_names?.length);
  if (bands.length === 0) return null;
  return (
    <>
      {bands.map((l) => {
        const members = l.member_names!;
        const listed = members.slice(0, MAX_LISTED_MEMBERS).join(", ");
        const names =
          members.length > MAX_LISTED_MEMBERS
            ? i18n.t("charts.othersBandMore", { names: listed, count: members.length - MAX_LISTED_MEMBERS })
            : listed;
        const band = l.name_i18n_key ? i18n.t(l.name_i18n_key, l.name_i18n_params) : l.name;
        return (
          <p key={band} style={{ margin: "var(--space-2) 0 0", color: "var(--chart-tooltip-text-muted, #94a3b8)", fontSize: "var(--chart-tooltip-font-size, 11px)", maxWidth: "28rem" }}>
            {i18n.t("charts.othersBandMembers", { band, names })}
          </p>
        );
      })}
    </>
  );
}
