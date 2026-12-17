import { STRIP_BREAKDOWN_MAX_LINES } from "nw-tracker-contracts/dto/apiConstants";
import i18n from "./i18n";
import type { DashboardResponse, NavTreeNodeDto } from "./types";

/**
 * One top-level block of a card's breakdown (a sub-group's head line with its nested lines, or
 * one account line), keyed as the server keys it (`a:<account id>` / `g:<group slug>`).
 */
export type BreakdownBlock<L extends CapLine = CapLine> = { key: string; lines: L[] };

/** The part of a breakdown line this module makes or reads (`CardBreakdownLine` is one). */
type CapLine = {
  label: string;
  value: number | null;
  depth: 0 | 1 | 2;
  to?: string;
  more?: true;
  /** On the closing «+N more» line: the left-out blocks' lines, drawn in its place when it is opened. */
  hidden_lines?: CapLine[];
};

export function breakdownBlockKey(node: Pick<NavTreeNodeDto, "account_id" | "slug">): string {
  return node.account_id != null ? `a:${node.account_id}` : `g:${node.slug}`;
}

export function accountBreakdownBlockKey(accountId: number): string {
  return `a:${accountId}`;
}

type CapDash = Pick<DashboardResponse, "card_metrics_by_slug"> & { pending?: boolean };

function moreLine(depth: 0 | 1 | 2, value: number | null, hidden: readonly BreakdownBlock<CapLine>[]): CapLine {
  return {
    label: i18n.t("dashboard.breakdownMore", { count: hidden.length }),
    value,
    depth,
    more: true,
    hidden_lines: hidden.flatMap((b) => b.lines),
  };
}

/** A list of sibling lines under a head line (a group's children) rather than a card's top level. */
export type NestedList = { parent: NavTreeNodeDto; depth: 1 | 2 };

/**
 * The blocks of one list a card draws — its top level, or the lines under a head line when
 * `nested` names the group heading them — past `STRIP_BREAKDOWN_MAX_LINES` of them: the server
 * says which stay (`breakdown_cap` / `breakdown_nested_caps[<group slug>]`, with the left-out
 * blocks' sum) and the client cuts and draws, in its own order, then one closing line that holds
 * the left-out blocks' lines (in the same order), drawn in its place when opened. The pending frame (no balances yet) cuts by the nav node's
 * `strip_block_order` / `strip_nested_order` and draws the closing line blank. The client's
 * blocks must be the server's exactly: anything else is a drift between the two builders and throws.
 */
export function capBreakdownBlocks<L extends CapLine>(
  blocks: readonly BreakdownBlock<L>[],
  card: NavTreeNodeDto,
  dash: CapDash,
  nested?: NestedList
): (L | CapLine)[] {
  const what = nested ? `list under "${nested.parent.slug}" in "${card.slug}"` : `"${card.slug}"`;
  const closingDepth = nested ? nested.depth : 0;
  const flat = () => blocks.flatMap((b) => b.lines);
  if (dash.pending) {
    if (blocks.length <= STRIP_BREAKDOWN_MAX_LINES) return flat();
    const order = nested ? card.strip_nested_order?.[nested.parent.slug] : card.strip_block_order;
    if (!order) throw new Error(`breakdown cap: ${what} has no ${nested ? "strip_nested_order" : "strip_block_order"} on the nav node`);
    const position = (b: BreakdownBlock<L>) => {
      const at = order.indexOf(b.key);
      if (at < 0) throw new Error(`breakdown cap: block ${b.key} of ${what} is not in its strip order`);
      return at;
    };
    const ranked = [...blocks].sort((a, b) => position(a) - position(b));
    const shown = ranked.slice(0, STRIP_BREAKDOWN_MAX_LINES - 1);
    return [...shown.flatMap((b) => b.lines), moreLine(closingDepth, null, ranked.slice(shown.length))];
  }

  const metrics = dash.card_metrics_by_slug[card.slug];
  const cap = nested ? metrics?.breakdown_nested_caps?.[nested.parent.slug] : metrics?.breakdown_cap;
  if (!cap) {
    if (blocks.length > STRIP_BREAKDOWN_MAX_LINES) {
      throw new Error(`breakdown cap: ${what} has ${blocks.length} blocks and the server sent no cap`);
    }
    return flat();
  }
  const shownKeys = new Set(cap.shown);
  const known = new Set([...cap.shown, ...cap.hidden]);
  const mine = new Set(blocks.map((b) => b.key));
  if (known.size !== mine.size || [...known].some((k) => !mine.has(k))) {
    throw new Error(
      `breakdown cap: ${what} blocks [${[...mine].join(", ")}] differ from the server's [${[...known].join(", ")}]`
    );
  }
  return [
    ...blocks.filter((b) => shownKeys.has(b.key)).flatMap((b) => b.lines),
    moreLine(
      closingDepth,
      cap.hidden_value,
      blocks.filter((b) => !shownKeys.has(b.key))
    ),
  ];
}
