/** «Sounds», a global display preference: heard only under a theme that has sounds. */
export const UI_SOUNDS_LS_KEY = "nw-tracker.uiSounds";

export type UiSoundsChoice = "on" | "off";

export function isUiSoundsChoice(v: unknown): v is UiSoundsChoice {
  return v === "on" || v === "off";
}

export function persistUiSounds(on: boolean): void {
  try {
    localStorage.setItem(UI_SOUNDS_LS_KEY, on ? "on" : "off");
  } catch {
    /* ignore (private mode / node tests) */
  }
}

/** On unless stored off. */
export function readInitialUiSounds(): boolean {
  try {
    return localStorage.getItem(UI_SOUNDS_LS_KEY) !== "off";
  } catch {
    return true;
  }
}
