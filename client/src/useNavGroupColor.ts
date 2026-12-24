import { useCallback } from "react";
import { allocationBucketColor } from "./chartColors";
import { findNavNodeBySlug } from "./portfolioNavFromApi";
import { useSidebarNav } from "./queries/hooks";

/**
 * A net-worth group's colour by its nav slug, for a surface whose payload names buckets without
 * their colours: the one the server sends on the nav tree (the person's choice), and the group's
 * series token over the default palette while the tree has no such node (`fallbackKey`, a key of
 * `allocationBucketColor`, when it is not the slug).
 */
export function useNavGroupColor(): (slug: string, fallbackKey?: string) => string {
  const main = useSidebarNav().data?.main;
  return useCallback(
    (slug: string, fallbackKey: string = slug) => allocationBucketColor(fallbackKey, findNavNodeBySlug(main, slug)?.color_rgb),
    [main]
  );
}
