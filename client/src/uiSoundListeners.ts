/**
 * What the app hears without any component saying so: a press on a link, a row or tree node
 * opening or closing, and the unread count rising. Installed once, and only while the theme has
 * sounds and they are on.
 */
import { useEffect } from "react";
import { hashKey, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queries/keys";
import { playUiSound, unlockUiSounds, useUiSoundScheme } from "./uiSounds";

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
  hasAttribute: (name: string) => boolean;
  matches: (selectors: string) => boolean;
};

/**
 * What acting on `el` does to it as an expander: a row, group or section that opens in place.
 * A control that opens a popup (`aria-haspopup`, a combobox) is not one.
 */
export function expanderSound(el: Acting): "expand" | "collapse" | null {
  const open = el.getAttribute("aria-expanded");
  if (open === null || el.hasAttribute("aria-haspopup") || el.matches("[role=combobox], :disabled")) return null;
  return open === "true" ? "collapse" : "expand";
}

function actingElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest(ACTS) : null;
}

export function installUiSoundListeners(queryClient: QueryClient): () => void {
  const listening = new AbortController();
  const options = { capture: true, signal: listening.signal };

  document.addEventListener(
    "pointerdown",
    (e) => {
      unlockUiSounds();
      if (e.button !== 0) return;
      const link = actingElement(e.target);
      if (!(link instanceof HTMLAnchorElement)) return;
      // Not `aria-current`: a parent's link carries it on its child pages, and still navigates.
      if (isCurrentPageHref(link.href, location.href)) return;
      playUiSound("link-press", { gesture: true });
    },
    options
  );
  // A touch grants the gesture when the finger lifts.
  document.addEventListener("pointerup", unlockUiSounds, options);
  // On click, captured before the handler toggles: the state read is the one being left.
  const expander = (target: EventTarget | null) => {
    const el = actingElement(target);
    const sound = el && expanderSound(el);
    if (sound) playUiSound(sound, { gesture: true });
  };
  document.addEventListener("click", (e) => expander(e.target), options);
  // A row that is a `role="button"` toggles on its own key handler, with no click.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") return;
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
