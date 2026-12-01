/**
 * Where each event's labels sit on a credit-card lane (`CreditCardGroupLanes`), in pixels: the
 * kind over the dot and the amount under it, centred on the dot or running from it to one side
 * («start»: from the dot rightwards, «end»: ending at the dot), so that every label stays inside
 * the lane and clear of its neighbours on the same two lines. Only when no side keeps an event
 * clear of the one before it does it drop to a second tier (its amount and kind under the first
 * tier's amount line), where it is placed by the same rule against the second tier's own labels.
 * Layout only: the events' order and positions are the server's.
 */

export type LaneLabelAlign = "center" | "start" | "end";
export type LaneLabelPlacement = { align: LaneLabelAlign; tier: 0 | 1 };

/** A dot's radius: a label running to one side starts (or ends) this far past its day. */
const DOT_R = 5;
/** The least room between two labels on one line. */
const GAP = 8;

function spanOf(align: LaneLabelAlign, x: number, w: number): readonly [number, number] {
  if (align === "start") return [x - DOT_R, x - DOT_R + w];
  if (align === "end") return [x + DOT_R - w, x + DOT_R];
  return [x - w / 2, x + w / 2];
}

const ALIGNS = ["center", "end", "start"] as const;

/** The furthest right a label can start while staying inside the lane (null: no side fits). */
function latestLeft(x: number, w: number, laneWidth: number): number | null {
  const lefts = ALIGNS.map((align) => spanOf(align, x, w)).filter(([left, right]) => left >= -0.5 && right <= laneWidth + 0.5);
  return lefts.length ? Math.max(...lefts.map(([left]) => left)) : null;
}

type Option = { align: LaneLabelAlign; span: readonly [number, number] };

/** The sides that keep the label inside the lane, in order of preference (centre, end, start). */
function insideOptions(x: number, w: number, laneWidth: number): Option[] {
  const inside = ALIGNS.map((align) => ({ align, span: spanOf(align, x, w) })).filter(
    ({ span: [left, right] }) => left >= -0.5 && right <= laneWidth + 0.5
  );
  // A label wider than the lane keeps nothing inside: it starts at its dot.
  return inside.length ? inside : [{ align: "start", span: spanOf("start", x, w) }];
}

/**
 * Of the options clear of a line's previous label (right edge `prevRight`), the first that still
 * leaves the next event room to start at `nextLeft`, else the one ending furthest left; null when
 * none is clear.
 */
function pick(options: readonly Option[], prevRight: number, nextLeft: number | null): Option | null {
  const clear = options.filter(({ span: [left] }) => left >= prevRight + GAP);
  if (clear.length === 0) return null;
  const roomy = nextLeft == null ? clear : clear.filter(({ span: [, right] }) => right + GAP <= nextLeft);
  return roomy[0] ?? clear.reduce((a, b) => (b.span[1] < a.span[1] ? b : a));
}

/**
 * Left to right: each event takes the first of centre, end and start that stays inside the lane
 * and clear of the previous first-tier label, preferring one that still leaves the next event room
 * on some side inside the lane (so the earlier of two near events ends at its dot and the later
 * starts at its own, or ends at it against the lane's right edge). With none clear it takes the
 * second tier, by the same rule against the previous second-tier label; with none clear there
 * either (events packed tighter than two labels can hold), the side furthest right, so it overlaps
 * the least.
 *
 * @param xs each event's dot, in px from the lane's left edge, in order
 * @param widths each event's label width (the wider of its kind and its amount), in px
 */
export function laneLabelLayout(
  xs: readonly number[],
  widths: readonly number[],
  laneWidth: number
): LaneLabelPlacement[] {
  if (xs.length !== widths.length) throw new Error(`lane labels: ${xs.length} dots, ${widths.length} widths`);
  const out: LaneLabelPlacement[] = [];
  const prevRight: [number, number] = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (let i = 0; i < xs.length; i++) {
    const options = insideOptions(xs[i]!, widths[i]!, laneWidth);
    const nextLeft = i + 1 < xs.length ? latestLeft(xs[i + 1]!, widths[i + 1]!, laneWidth) : null;
    const first = pick(options, prevRight[0], nextLeft);
    if (first != null) {
      out.push({ align: first.align, tier: 0 });
      prevRight[0] = first.span[1];
      continue;
    }
    const second =
      pick(options, prevRight[1], nextLeft) ?? options.reduce((a, b) => (b.span[0] > a.span[0] ? b : a));
    out.push({ align: second.align, tier: 1 });
    prevRight[1] = second.span[1];
  }
  return out;
}
