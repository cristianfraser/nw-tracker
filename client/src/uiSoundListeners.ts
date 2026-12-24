/**
 * What the app hears without any component saying so: a press on a link or any button, a row or
 * tree node opening or closing, and the unread count rising. One press is one sound: what a press
 * does is told apart here, and a plain button's click yields to whatever its handlers claimed (a
 * dialog opening or closing; a theme switch, which is silent). Installed once, and only while the
 * theme has sounds and they are on.
 */
import { useEffect, type RefObject } from "react";
import { hashKey, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queries/keys";
import { isUserClick } from "./tapPress";
import { forgetDialogOpening, playUiSound, playUiSoundOncePerSession, prepareUiSounds, restUiSounds, uiSoundClaims, uiSoundInput, uiSoundPressWrote, unlockUiSounds, useUiSoundScheme } from "./uiSounds";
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

/** What clicks as a button does. */
const BUTTONS = [
  "button",
  "summary",
  "select",
  ...["checkbox", "radio", "button", "submit", "reset", "file"].map((type) => `input[type=${type}]`),
  ...["button", "tab", "switch", "radio", "checkbox", "option", "menuitem", "menuitemradio", "menuitemcheckbox"].map((role) => `[role=${role}]`),
].join(", ");
/** The element a press or click on `target` acts on. */
const ACTS = `a[href], input, textarea, label, [aria-expanded], ${BUTTONS}`;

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

const POPUP = "[aria-haspopup]:not([aria-haspopup=dialog])";

/** Whether pressing `el` is a button's press (a link and a text field are not). */
export function isButtonPress(el: { matches: (selectors: string) => boolean }): boolean {
  return el.matches(BUTTONS) && !el.matches(":disabled, [aria-disabled=true]");
}

type Pressable = { getAttribute: (name: string) => string | null; matches: (selectors: string) => boolean };

/**
 * A checkbox or a switch, and what it becomes: read as its click arrives, when a checkbox already
 * carries the new state and `aria-checked` still the old one. A radio is a choice, not a switch.
 */
export function checkSound(el: Pressable & { checked?: boolean }): "toggle-on" | "toggle-off" | null {
  if (el.matches(":disabled, [aria-disabled=true]")) return null;
  if (el.matches("input[type=checkbox]")) return el.checked ? "toggle-on" : "toggle-off";
  if (!el.matches("[role=switch], [role=checkbox]")) return null;
  return el.getAttribute("aria-checked") === "true" ? "toggle-off" : "toggle-on";
}

/**
 * What a press on an `aria-pressed` button was, told by what changed: another of its row changing,
 * or a press on the one already chosen, is a segmented choice (a button's click); otherwise it is a
 * toggle, going the other way than it stood.
 */
export function pressedSound(was: boolean, is: boolean, another: { changed: boolean; exists: boolean }): "button-press" | "toggle-on" | "toggle-off" {
  if (another.changed || (another.exists && was && is)) return "button-press";
  return was ? "toggle-off" : "toggle-on";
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

  prepareUiSounds();
  const linkPress = (el: HTMLAnchorElement) => {
    // Not `aria-current`: a parent's link carries it on its child pages, and still navigates.
    if (!isCurrentPageHref(el.href, location.href)) playUiSound("link-press", { gesture: true });
  };
  const timers = new Set<number>();
  /**
   * What a click (or a `role="button"` element's key) does, in one place. A link and an expander
   * are known from the element. A plain button is not: its handlers may open or close a dialog or
   * switch the theme, so its click waits for them to run (a task later) and yields to what they
   * claimed.
   */
  const act = (el: Element) => {
    const toggles = expanderSound(el) ?? checkSound(el as HTMLInputElement);
    if (toggles) {
      playUiSound(toggles, { gesture: true });
      return;
    }
    if (!isButtonPress(el)) return;
    const before = uiSoundClaims();
    const was = el.getAttribute("aria-pressed");
    const row = was === null ? [] : [...(el.parentElement?.children ?? [])].filter((other) => other !== el && other.hasAttribute("aria-pressed"));
    const stood = row.map((other) => other.getAttribute("aria-pressed"));
    const timer = window.setTimeout(() => {
      timers.delete(timer);
      if (uiSoundClaims() !== before) return;
      const sound =
        was === null
          ? "button-press"
          : pressedSound(was === "true", el.getAttribute("aria-pressed") === "true", {
              changed: row.some((other, i) => other.getAttribute("aria-pressed") !== stood[i]),
              exists: row.length > 0,
            });
      // A write speaks for a plain click; a toggle that writes is still heard as a toggle.
      if (sound !== "button-press" || !uiSoundPressWrote()) playUiSound(sound, { gesture: true });
    });
    timers.add(timer);
  };
  /**
   * A popup's trigger may open going down and its underlay take the click (react-aria's), so it is
   * heard on the press: the mouse going down, or the key.
   */
  let pressed: Element | null = null;
  const popupPress = (el: Element | null) => {
    // A dialog's trigger opens on the click, and the dialog is the sound.
    if (!el?.matches(POPUP) || !isButtonPress(el)) return;
    pressed = el;
    playUiSound("button-press", { gesture: true });
  };
  /** The last pointer was a finger or a pen: a press of it may only be starting a scroll. */
  let touching = false;
  /** The last input was a key: its click is told so, not by `detail` (1 for Enter on a link in Firefox). */
  let byKey = false;
  /** A held key repeats its clicks; the first is heard. */
  let repeating = false;
  document.addEventListener(
    "pointerdown",
    (e) => {
      uiSoundInput();
      forgetDialogOpening();
      byKey = false;
      repeating = false;
      pressed = null;
      touching = e.pointerType !== "mouse";
      if (touching) return;
      unlockUiSounds();
      const el = actingElement(e.target);
      if (!isPlainPress(e)) return;
      if (el instanceof HTMLAnchorElement) linkPress(el);
      else popupPress(el);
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
      const el = actingElement(e.target);
      // A script's click is nobody's press.
      if (!el || !isUserClick(e) || (byKey && repeating) || !isPlainPress(e)) return;
      if (el instanceof HTMLAnchorElement) {
        // A mouse's press was heard going down.
        if (byKey || touching) linkPress(el);
      } else if (el !== pressed) act(el);
    },
    options
  );
  // An element with `role="button"` that is no button acts on its own key handler, with no click.
  document.addEventListener(
    "keydown",
    (e) => {
      if (MODIFIER_KEYS.has(e.key)) return;
      uiSoundInput();
      forgetDialogOpening();
      byKey = true;
      repeating = e.repeat;
      pressed = null;
      unlockUiSounds();
      if ((e.key !== "Enter" && e.key !== " ") || e.repeat || !(e.target instanceof Element)) return;
      if (e.target.matches(POPUP)) popupPress(e.target);
      else if (e.target.matches("[role=button]:not(button)")) act(e.target);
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
    for (const timer of timers) window.clearTimeout(timer);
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
