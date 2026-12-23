/**
 * What the app hears without any component saying so: a press on a link, a row or tree node
 * opening or closing, and the unread count rising. Installed once, and only while the theme has
 * sounds and they are on.
 */
import { useEffect, type RefObject } from "react";
import { hashKey, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queries/keys";
import { forgetDialogOpening, playUiSound, playUiSoundOncePerSession, restUiSounds, unlockUiSounds, useUiSoundScheme } from "./uiSounds";
import type { UiSoundEvent } from "./uiSoundPatches";

/** Whether following `href` from `current` stays on the same page (a `#section` of it included). */
export function isCurrentPageHref(href: string, current: string): boolean {
  const to = new URL(href, current);
  const from = new URL(current);
  const path = (url: URL) => url.pathname.replace(/\/+$/, "");
  return to.origin === from.origin && path(to) === path(from) && to.search === from.search;
}

/** The unread count rose: the first count seen is where it starts, never a rise. */
export function unreadRose(seen: number | null, count: number): boolean {
  return seen !== null && count > seen;
}

/** The element a press or click on `target` acts on. */
const ACTS = "a[href], button, input, select, textarea, label, [role=button], [aria-expanded]";

type Acting = {
  getAttribute: (name: string) => string | null;
  matches: (selectors: string) => boolean;
  querySelector: (selectors: string) => unknown;
};

/**
 * What acting on `el` does to it as an expander: a row, tree node or section that opens in place.
 * Such a control carries a disclosure caret (`data-disclosure`) or, having none, says
 * `data-ui-sound="expander"`; `aria-expanded` alone (a form's button, a popup's trigger) is not
 * one, and `data-ui-sound="none"` silences a caret's control.
 */
export function expanderSound(el: Acting): "expand" | "collapse" | null {
  const open = el.getAttribute("aria-expanded");
  const said = el.getAttribute("data-ui-sound");
  if (open === null || said === "none" || el.matches(":disabled")) return null;
  if (said !== "expander" && !el.matches("[data-disclosure]") && !el.querySelector("[data-disclosure]")) return null;
  return open === "true" ? "collapse" : "expand";
}

/** A link is heard on the press only for a plain primary press: with a key held it does something else. */
export function isPlainPress(e: { button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock", "Fn", "Escape"]);

function actingElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest(ACTS) : null;
}

export function installUiSoundListeners(queryClient: QueryClient): () => void {
  const listening = new AbortController();
  const options = { capture: true, signal: listening.signal };

  const expander = (el: Element | null) => {
    const sound = el && expanderSound(el);
    if (sound) playUiSound(sound, { gesture: true });
  };
  const linkPress = (target: EventTarget | null) => {
    const el = actingElement(target);
    // Not `aria-current`: a parent's link carries it on its child pages, and still navigates.
    if (el instanceof HTMLAnchorElement && !isCurrentPageHref(el.href, location.href)) playUiSound("link-press", { gesture: true });
  };
  /** The last pointer was a finger or a pen: a press of it may only be starting a scroll. */
  let touching = false;
  document.addEventListener(
    "pointerdown",
    (e) => {
      forgetDialogOpening();
      touching = e.pointerType !== "mouse";
      if (touching) return;
      unlockUiSounds();
      if (isPlainPress(e)) linkPress(e.target);
    },
    options
  );
  // A touch grants the gesture when the finger lifts.
  document.addEventListener("pointerup", unlockUiSounds, options);
  // Captured before the handler toggles: the state read is the one being left.
  document.addEventListener(
    "click",
    (e) => {
      unlockUiSounds();
      // A tap on a link (`detail` 0 is a key's click).
      if (touching && e.detail > 0 && isPlainPress(e)) linkPress(e.target);
      expander(actingElement(e.target));
    },
    options
  );
  // A row that is a `role="button"` toggles on its own key handler, with no click.
  document.addEventListener(
    "keydown",
    (e) => {
      if (MODIFIER_KEYS.has(e.key)) return;
      forgetDialogOpening();
      unlockUiSounds();
      if ((e.key === "Enter" || e.key === " ") && !e.repeat && e.target instanceof Element && e.target.matches("[role=button]:not(button)")) {
        expander(e.target);
      }
    },
    options
  );

  // Heard where it is already polled (the sidebar's badge); a hidden tab does not poll, so a
  // burst while away arrives as one rise.
  const unread = queryKeys.messagesUnread();
  const hash = hashKey(unread);
  let seen = queryClient.getQueryData<{ count: number }>(unread)?.count ?? null;
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.query.queryHash !== hash) return;
    const count = (event.query.state.data as { count: number } | undefined)?.count;
    if (count === undefined) return;
    if (unreadRose(seen, count)) playUiSound("notification");
    seen = count;
  });

  return () => {
    listening.abort();
    unsubscribe();
    restUiSounds();
  };
}

/** Mounted once, by the app's tree. */
export function useUiSoundListeners(on: boolean): void {
  const scheme = useUiSoundScheme();
  const queryClient = useQueryClient();
  const listen = on && scheme !== "none";
  useEffect(() => {
    if (!listen) return;
    return installUiSoundListeners(queryClient);
  }, [listen, queryClient]);
}

/**
 * A notice heard once per browser session while `visible` (false too while «Sounds» is off). One
 * that appears before any gesture (on page load) is heard with the first one, unless that gesture
 * is on the notice itself.
 */
export function useUiSoundOncePerSession(event: UiSoundEvent, id: string, visible: boolean, notice: RefObject<HTMLElement | null>): void {
  const scheme = useUiSoundScheme();
  const waits = visible && scheme !== "none";
  useEffect(() => {
    if (!waits || playUiSoundOncePerSession(event, id)) return;
    const listening = new AbortController();
    const onGesture = (e: Event) => {
      if (e.target instanceof Node && notice.current?.contains(e.target)) return;
      if (playUiSoundOncePerSession(event, id, { gesture: true })) listening.abort();
    };
    for (const type of ["click", "keydown"]) document.addEventListener(type, onGesture, { capture: true, signal: listening.signal });
    return () => listening.abort();
  }, [event, id, waits, notice]);
}
