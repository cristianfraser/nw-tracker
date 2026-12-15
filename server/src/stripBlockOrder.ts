import { STRIP_BREAKDOWN_MAX_LINES } from "nw-tracker-contracts/dto/apiConstants";
import { cardOrderValue } from "./navGlanceOrder.js";
import type { NavTreeNodeDto } from "./navTree.js";
import { nodeValue } from "./nodeValue.js";
import {
  rankStripBlocks,
  stripBlockSources,
  stripBreakdownIsCappable,
  stripNestedLists,
  type StripBlockSource,
} from "./stripBreakdownCap.js";

function rankedKeys(sources: readonly StripBlockSource[], ymd: string): string[] {
  const blocks = sources.map((s) => ({
    key: s.key,
    value:
      s.node.account_id != null
        ? nodeValue([{ account_id: s.node.account_id }], ymd, "clp", { netsLinkedCards: false })
        : cardOrderValue(s.node.slug, ymd),
  }));
  return rankStripBlocks(blocks).map((b) => b.key);
}

/**
 * The keys of a card's blocks (`strip_block_order`) and of each list of lines under a head line
 * (`strip_nested_order`, by the parent group's slug) ranked by yesterday's value in pesos, stored
 * like `card_order_value`, for the pending strip, whose rows carry no balance yet. Only the lists
 * past `STRIP_BREAKDOWN_MAX_LINES` appear; absent while everything fits.
 */
export function stripBlockOrder(
  node: NavTreeNodeDto,
  ymd: string
): { top?: string[]; nested?: Record<string, string[]> } {
  if (!stripBreakdownIsCappable(node)) return {};
  const top = stripBlockSources(node);
  const nested: Record<string, string[]> = {};
  for (const l of stripNestedLists(node)) {
    if (l.sources.length > STRIP_BREAKDOWN_MAX_LINES) nested[l.parentSlug] = rankedKeys(l.sources, ymd);
  }
  return {
    ...(top.length > STRIP_BREAKDOWN_MAX_LINES ? { top: rankedKeys(top, ymd) } : {}),
    ...(Object.keys(nested).length > 0 ? { nested } : {}),
  };
}
