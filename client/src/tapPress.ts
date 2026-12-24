import type { TouchEvent } from "react";

/**
 * Presses a control when the finger lifts instead of waiting for the browser's click. iOS Safari
 * drops the click of a tap when a control anywhere on the page appears while the finger is down (it
 * takes the tap for a hover that opened a menu), and when the page was too busy to answer the touch in
 * time. The demo's About page does both in its first seconds, as its live preview fills in.
 * For the few controls of such a page, spread on the element: `<button {...tapPress} onClick={…}>`.
 *
 * The click is dispatched on the control, so `onClick` and every listener on the page see it as
 * usual; `isUserClick` tells it from a script's. A drag, a long press, a second finger, and a touch
 * the browser keeps for itself (a scroll) are left to the browser.
 */

/** A finger that travels further is dragging (px). */
const TAP_MAX_TRAVEL_PX = 10;
/** A finger held longer is asking for the browser's long press (ms). */
const TAP_MAX_HOLD_MS = 500;

export type TouchPoint = { x: number; y: number; at: number };

/** Times are the touches' own (`timeStamp`), so a page that was busy meanwhile does not count. */
export function isTap(down: TouchPoint, up: TouchPoint): boolean {
  return Math.hypot(up.x - down.x, up.y - down.y) <= TAP_MAX_TRAVEL_PX && up.at - down.at <= TAP_MAX_HOLD_MS;
}

const tapClicks = new WeakSet<Event>();

/** A person's click: the browser's own, or the one dispatched here for a tap. */
export function isUserClick(e: Event): boolean {
  return e.isTrusted || tapClicks.has(e);
}

let down: TouchPoint | null = null;

function pointOf(e: TouchEvent<HTMLElement>): TouchPoint | null {
  const touch = e.changedTouches[0];
  return touch ? { x: touch.clientX, y: touch.clientY, at: e.nativeEvent.timeStamp } : null;
}

export const tapPress = {
  onTouchStart(e: TouchEvent<HTMLElement>): void {
    down = e.touches.length === 1 ? pointOf(e) : null;
  },
  onTouchEnd(e: TouchEvent<HTMLElement>): void {
    const from = down;
    const to = pointOf(e);
    down = null;
    if (!from || !to || !e.cancelable || !isTap(from, to)) return;
    // No click of the browser's follows, or the control would be pressed twice.
    e.preventDefault();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, view: window, detail: 1, clientX: to.x, clientY: to.y });
    tapClicks.add(click);
    e.currentTarget.dispatchEvent(click);
  },
};
