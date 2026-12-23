/**
 * The About page's live preview in a window layout (`--about-layout: window`): an iframe of
 * `/dashboard` at a phone's width, so the app's own width queries give the phone layout. The frame
 * is known by its `window.name`, which stays across the navigations inside it. A framed app draws
 * its pages alone (`BareShell`, App.tsx) and no About page (a preview inside the preview). What runs
 * outside the app's tree checks for itself: the dev panel and the click log (`main.tsx`,
 * `devPanel.ts`), the sound engine, which borrows the page's (`uiSounds.ts`), and `index.html`'s
 * analytics beacon, which repeats the name.
 */
export const ABOUT_PREVIEW_FRAME_NAME = "nw-about-preview";

/** What the framed app posts to its page once the dashboard's cards carry real numbers. */
export const ABOUT_PREVIEW_READY = "nw-tracker:about-preview-ready";

export const IN_ABOUT_PREVIEW =
  typeof window !== "undefined" && window.parent !== window && window.name === ABOUT_PREVIEW_FRAME_NAME;

export function reportAboutPreviewReady(): void {
  window.parent.postMessage(ABOUT_PREVIEW_READY, window.location.origin);
}
