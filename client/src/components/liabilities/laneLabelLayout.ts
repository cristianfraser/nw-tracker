/**
 * Where each event's labels sit on a credit-card lane (`CreditCardGroupLanes`), in pixels: the
 * kind over the dot and the amount under it, centred on the dot or running from it to one side
 * («start»: from the dot rightwards, «end»: ending at the dot), so that every label stays inside
 * the lane and clear of its neighbours on the same two lines. A lane has one height: a label with
 * no clear side is hidden (its dot stays on the axis, and its hover / tap card says what it is).
 * Layout only: the events' order and positions are the server's.
 */

export type LaneLabelAlign = "center" | "start" | "end";
export type LaneLabelPlacement = { align: LaneLabelAlign; hidden: boolean };

/**
 * Which label keeps its place when two collide, lower first: an amount due on a closed bill (an
 * overdue one first), then the close, then an open bill's estimated pay-by. Among equals the
 * earlier event (the lane lists them by date).
 */
export function laneEventRank(e: { kind: "close" | "pay_by"; estimate: boolean; days: number }): number {
  if (e.kind === "close") return 2;
  if (e.estimate) return 3;
  return e.days < 0 ? 0 : 1;
}

/** A dot's radius: a label running to one side starts (or ends) this far past its day. */
const DOT_R = 5;
/** The least room between two labels on one line. */
const GAP = 8;

type Span = readonly [number, number];
type Option = { align: LaneLabelAlign; span: Span };

function spanOf(align: LaneLabelAlign, x: number, w: number): Span {
  if (align === "start") return [x - DOT_R, x - DOT_R + w];
  if (align === "end") return [x + DOT_R - w, x + DOT_R];
  return [x - w / 2, x + w / 2];
}

const ALIGNS = ["center", "end", "start"] as const;

/** The sides that keep the label inside the lane, in order of preference (centre, end, start). */
function insideOptions(x: number, w: number, laneWidth: number): Option[] {
  const inside = ALIGNS.map((align) => ({ align, span: spanOf(align, x, w) })).filter(
    ({ span: [left, right] }) => left >= -0.5 && right <= laneWidth + 0.5
  );
  // A label wider than the lane keeps nothing inside: it starts at its dot.
  return inside.length ? inside : [{ align: "start", span: spanOf("start", x, w) }];
}

function clearOf(span: Span, placed: readonly Span[]): boolean {
  return placed.every(([l, r]) => span[0] >= r + GAP || span[1] + GAP <= l);
}

/**
 * Events take their labels in rank order ({@link laneEventRank}, then date): each the first of
 * centre, end and start that stays inside the lane and clear of the labels already shown, preferring
 * the side that leaves the most events still to place a clear side (so two near events turn away
 * from each other); an event with no clear side is hidden.
 *
 * @param xs each event's dot, in px from the lane's left edge, in date order
 * @param widths each event's label width (the wider of its kind and its amount), in px
 * @param ranks each event's {@link laneEventRank}
 */
export function laneLabelLayout(
  xs: readonly number[],
  widths: readonly number[],
  ranks: readonly number[],
  laneWidth: number
): LaneLabelPlacement[] {
  if (xs.length !== widths.length || xs.length !== ranks.length) {
    throw new Error(`lane labels: ${xs.length} dots, ${widths.length} widths, ${ranks.length} ranks`);
  }
  const options = xs.map((x, i) => insideOptions(x, widths[i]!, laneWidth));
  const order = xs.map((_, i) => i).sort((a, b) => ranks[a]! - ranks[b]! || a - b);
  const out: LaneLabelPlacement[] = xs.map(() => ({ align: "center", hidden: true }));
  const placed: Span[] = [];
  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    const clear = options[i]!.filter((o) => clearOf(o.span, placed));
    if (clear.length === 0) continue;
    const rest = order.slice(k + 1);
    // How many of the events still to place keep a clear side beside this choice.
    const roomLeft = (o: Option) =>
      rest.filter((j) => options[j]!.some((p) => clearOf(p.span, [...placed, o.span]))).length;
    let best = clear[0]!;
    let bestRoom = roomLeft(best);
    for (const o of clear.slice(1)) {
      const room = roomLeft(o);
      if (room > bestRoom) {
        best = o;
        bestRoom = room;
      }
    }
    out[i] = { align: best.align, hidden: false };
    placed.push(best.span);
  }
  return out;
}

/** Half the width of a dot's hit area when no other dot is near: a 24px target, the app's tap size. */
export const DOT_HIT_HALF = 12;

/** How far a dot's hit area reaches to each side of its day, in px. */
export type LaneDotHitExtent = { left: number; right: number };

/**
 * Each dot's hit area, from its day: {@link DOT_HIT_HALF} to each side, cut at the midpoint to the
 * nearest dot on that side, so two hit areas never overlap and a tap between two near dots opens
 * the nearer one. Dots on the very same pixel share their area (the later one, drawn on top, wins).
 *
 * @param xs each event's dot, in px from the lane's left edge
 */
export function laneDotHitExtents(xs: readonly number[], half: number = DOT_HIT_HALF): LaneDotHitExtent[] {
  return xs.map((x, i) => {
    let left = half;
    let right = half;
    xs.forEach((other, j) => {
      if (j === i || other === x) return;
      const mid = Math.abs(other - x) / 2;
      if (other < x) left = Math.min(left, mid);
      else right = Math.min(right, mid);
    });
    return { left, right };
  });
}
