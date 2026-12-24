import { useMemo } from "react";
import { seriesTotalColor } from "../../chartTheme";
import type { FlowsPlBucketSlug } from "../../types";
import { useNavGroupColor } from "../../useNavGroupColor";

/** The /flows P/L page's buckets in the server's order (`FLOWS_PL_BUCKETS`), each with its nav group. */
export const FLOWS_PL_BUCKET_NAV_SLUGS: readonly { slug: FlowsPlBucketSlug; navSlug: string }[] = [
  { slug: "brokerage", navSlug: "brokerage" },
  { slug: "retirement", navSlug: "retirement" },
  { slug: "cash", navSlug: "cash_eqs" },
  { slug: "real_estate", navSlug: "real_estate" },
];

export type FlowsPlBucketSeries = readonly { slug: FlowsPlBucketSlug; color: string }[];

/** Those buckets, each in its nav group's colour: the «P/L by bucket» chart's bars and the period rows. */
export function useFlowsPlBucketSeries(): FlowsPlBucketSeries {
  const colorOf = useNavGroupColor();
  return useMemo(() => FLOWS_PL_BUCKET_NAV_SLUGS.map(({ slug, navSlug }) => ({ slug, color: colorOf(navSlug) })), [colorOf]);
}

/** The total's line on the chart and its mark on a row's bar. */
export const FLOWS_PL_TOTAL_COLOR = seriesTotalColor("#e2e8f0");
