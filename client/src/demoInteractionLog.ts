import {
  DEMO_INTERACTION_NAME,
  DEMO_INTERACTIONS_MAX_BATCH,
  USAGE_INTERACTIONS_PATH,
} from "nw-tracker-contracts/dto/apiConstants";
import type { DemoInteraction } from "nw-tracker-contracts/requests/usage";
import { isUserClick } from "./tapPress";

/**
 * The hosted demo's click log (server: `demoAnalytics.ts`): which section and control a visitor
 * used. One listener on the document; a component only names itself:
 *
 * - `data-tile` / `data-track-section`: the section the click fell in;
 * - `data-track`: the control. A tracked `<select>` is logged as `<name>:<chosen value>` when it changes.
 *
 * Only names written in the code and link addresses are sent: never a control's text or
 * accessible name (they are translated, and may carry names and amounts), nor anything typed
 * (/privacy says so). A control without a name is logged as its kind («button»).
 */

const SECTION = "[data-tile], [data-track-section]";
const CONTROL = "[data-track], a[href], button, summary, input, textarea, select, [role='button'], [role='option']";
const FLUSH_MS = 5_000;

function nameOrNull(raw: string | null | undefined): string | null {
  return raw != null && DEMO_INTERACTION_NAME.test(raw) ? raw : null;
}

/** A link as a control: its page inside the app, its host outside, `mailto` for an address. */
export function linkControlName(href: string, appOrigin: string): string {
  const url = new URL(href, appOrigin);
  if (url.origin === appOrigin) return nameOrNull(`link:${url.pathname}`) ?? "link";
  if (url.protocol === "http:" || url.protocol === "https:") return nameOrNull(`out:${url.host}`) ?? "out";
  return url.protocol.replace(/:$/, "");
}

function controlName(control: Element): string {
  const track = nameOrNull(control.getAttribute("data-track"));
  if (track) return track;
  if (control instanceof HTMLAnchorElement) return linkControlName(control.href, window.location.origin);
  return control.getAttribute("role") ?? control.tagName.toLowerCase();
}

function sectionName(target: Element): string | null {
  const section = target.closest(SECTION);
  return nameOrNull(section?.getAttribute("data-track-section") ?? section?.getAttribute("data-tile"));
}

let pending: DemoInteraction[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function flush(): void {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  if (pending.length === 0) return;
  const body = JSON.stringify({ events: pending });
  pending = [];
  if (navigator.sendBeacon?.(USAGE_INTERACTIONS_PATH, new Blob([body], { type: "application/json" }))) return;
  void fetch(USAGE_INTERACTIONS_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {
    /* telemetry must never surface an error to the user */
  });
}

function log(section: string | null, control: string | null): void {
  if (section == null && control == null) return;
  pending.push({ path: window.location.pathname, section, control });
  if (pending.length >= DEMO_INTERACTIONS_MAX_BATCH) flush();
  else flushTimer ??= setTimeout(flush, FLUSH_MS);
}

function onClick(e: MouseEvent): void {
  const target = e.target;
  if (!isUserClick(e) || !(target instanceof Element)) return;
  const control = target.closest(CONTROL);
  // A select is logged by what was chosen; a label's click comes again as its input's.
  if (control instanceof HTMLSelectElement) return;
  if (!control && target.closest("label")) return;
  log(sectionName(target), control && controlName(control));
}

function onChange(e: Event): void {
  const select = e.target;
  if (!e.isTrusted || !(select instanceof HTMLSelectElement)) return;
  const track = select.getAttribute("data-track");
  log(sectionName(select), (track && nameOrNull(`${track}:${select.value}`)) ?? "select");
}

/** Listens for the page's life. In the capture phase: a control may stop its click, or navigate on it. */
export function startDemoInteractionLog(): void {
  document.addEventListener("click", onClick, { capture: true });
  document.addEventListener("change", onChange, { capture: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
}
