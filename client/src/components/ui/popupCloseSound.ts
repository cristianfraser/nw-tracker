/**
 * Escape out of a drop-down or a popup menu folds it away with a sound: the press that opened it was
 * heard, and the app's listeners take Escape for no press (`uiSoundListeners.ts`). Silent where
 * sounds are off.
 */
import type { KeyboardEvent } from "react";
import { playUiSound } from "../../uiSounds";

export function popupCloseSound(e: KeyboardEvent): void {
  if (e.key === "Escape" && !e.repeat) playUiSound("collapse", { gesture: true });
}
