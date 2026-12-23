/**
 * The app's UI sounds, for a theme whose `--ui-sounds` trait names a scheme (`uiSoundPatches.ts`):
 * a small Web Audio synth and the rules of when it may be heard. Nothing sounds, and no
 * `AudioContext` is made, under a theme without sounds, with the preference off, in a framed copy
 * of the app, or before a user gesture (what happens then is dropped, never queued); a hidden
 * document is silent. The listeners are in `uiSoundListeners.ts`.
 *
 * The one frame that is heard is the About page's preview (`aboutPreviewFrame.ts`): it has no
 * engine of its own and asks the one of the page around it, so there is one context, preference
 * and limiter. It is heard only answering its own input.
 */
import { IN_ABOUT_PREVIEW } from "./aboutPreviewFrame";
import { oneOf, themeStore } from "./themeTraits";
import { PATCHES, SCHEME_PATCHES, UI_SOUND_SCHEMES, type Patch, type PatchName, type UiSoundEvent, type UiSoundScheme } from "./uiSoundPatches";
import { ceilingCurve, drawPatch } from "./uiSoundRender";
import { readInitialUiSounds } from "./uiSoundsPreference";

const MASTER_GAIN = 0.64;
export const MAX_SOUNDS_PER_SECOND = 4;
export const SAME_SOUND_GAP_MS = 80;
/** A burst of failed writes is one chord. */
const ERROR_GAP_MS = 500;
/**
 * The sounds nobody's input asks for: limited. Every other is heard each time, on top of what rings,
 * however fast: no timer tells two presses apart, since a busy page handles them back to back. Each
 * caller asks once per press.
 */
const UNASKED: ReadonlySet<UiSoundEvent> = new Set(["rows-arrived", "notification", "error"]);
/** How long a sound that starts again takes to leave. */
const CUT_S = 0.008;
/** The long ones start again instead of piling up. */
const RESTARTS: ReadonlySet<UiSoundEvent> = new Set(["dialog-refused", "error", "theme-on", "notification", "success", "delete"]);
/**
 * A gesture's sound still waiting for the context after this is dropped: a press answered late is
 * noise. The greeting of a theme switch may take its time (a cold context on a busy machine).
 */
const LATE_MS = 300;
const LATE_GREETING_MS = 3000;
/** Whether a sound asked for now is played: see `UNASKED`. */
export function createRateLimiter(): (event: UiSoundEvent, now: number) => boolean {
  let unasked: number[] = [];
  const last = new Map<UiSoundEvent, number>();
  return (event, now) => {
    if (!UNASKED.has(event)) return true;
    unasked = unasked.filter((t) => now - t < 1000);
    const previous = last.get(event);
    const gap = event === "error" ? ERROR_GAP_MS : SAME_SOUND_GAP_MS;
    if ((previous !== undefined && now - previous < gap) || unasked.length >= MAX_SOUNDS_PER_SECOND) return false;
    unasked.push(now);
    last.set(event, now);
    return true;
  };
}

export type UiSoundHost = {
  scheme: () => UiSoundScheme;
  /** The «Sounds» preference. */
  enabled: () => boolean;
  hidden: () => boolean;
  framed: () => boolean;
  /**
   * Whether the event being handled lets audio start: a mouse press, a click or a typed key does,
   * a finger going down or a bare modifier does not.
   */
  activating: () => boolean;
  now: () => number;
};

export function createUiSoundEngine(host: UiSoundHost) {
  let context: { ctx: AudioContext; master: GainNode } | null = null;
  const allow = createRateLimiter();
  /** Each patch drawn once, ahead of its use. */
  const drawn = new Map<PatchName, { buffer: AudioBuffer | null; done: Promise<AudioBuffer> }>();
  const ringing = new Map<UiSoundEvent, { source: AudioBufferSourceNode; level: GainNode }>();
  /** Sounds input has asked for, and dialogs about to say theirs: a plain button's click yields. */
  let claims = 0;
  /** Presses of pointer or key so far; the last one that was heard, and the last that wrote. */
  let presses = 0;
  let heardPress = -1;
  let writePress = -1;
  const activeScheme = () => {
    const scheme = host.scheme();
    return scheme === "none" || !host.enabled() || host.framed() ? null : scheme;
  };

  function drawing(name: PatchName) {
    let one = drawn.get(name);
    if (!one) {
      const made: { buffer: AudioBuffer | null; done: Promise<AudioBuffer> } = { buffer: null, done: drawPatch(PATCHES[name]) };
      void made.done.then((buffer) => (made.buffer = buffer));
      drawn.set(name, (one = made));
    }
    return one;
  }

  /** Draws the scheme's patches into buffers, ahead of their use. */
  function prepare(): void {
    const scheme = activeScheme();
    if (scheme) for (const name of Object.values(SCHEME_PATCHES[scheme])) drawing(name);
  }

  /** Call from a user gesture: makes the context, or wakes it. */
  function unlock() {
    if (!activeScheme()) return null;
    // An event that activates nothing would make a context that cannot run.
    if (!host.activating()) return context;
    prepare();
    if (!context) {
      const ctx = new AudioContext({ latencyHint: "interactive" });
      const master = ctx.createGain();
      master.gain.value = MASTER_GAIN;
      const ceiling = ctx.createWaveShaper();
      ceiling.curve = ceilingCurve();
      master.connect(ceiling);
      ceiling.connect(ctx.destination);
      context = { ctx, master };
    }
    if (context.ctx.state !== "running") void context.ctx.resume();
    return context;
  }

  /**
   * A drawn buffer and a bare `start()`, never an envelope scheduled on the live context: Firefox
   * hands a source and its automation to the audio thread only when the task ends, so a press
   * followed by a long render (a page, a dialog) asked for a time already passed, and was not heard.
   */
  function start({ ctx, master }: { ctx: AudioContext; master: GainNode }, patch: Patch, event: UiSoundEvent, buffer: AudioBuffer): void {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const [cents, db] = patch.vary ?? [0, 0];
    const either = () => Math.random() * 2 - 1;
    source.playbackRate.value = Math.pow(2, (either() * cents) / 1200);
    const level = ctx.createGain();
    level.gain.value = Math.pow(10, (either() * db) / 20);
    source.connect(level);
    level.connect(master);
    source.onended = () => {
      source.disconnect();
      level.disconnect();
    };
    if (RESTARTS.has(event)) {
      const last = ringing.get(event);
      if (last) {
        // Faded out, so the cut does not click.
        const now = ctx.currentTime;
        last.level.gain.setValueAtTime(last.level.gain.value, now);
        last.level.gain.linearRampToValueAtTime(0, now + CUT_S);
        last.source.stop(now + CUT_S);
      }
      ringing.set(event, { source, level });
    }
    source.start();
  }

  function emit(ready: { ctx: AudioContext; master: GainNode }, event: UiSoundEvent): boolean {
    const scheme = activeScheme();
    if (!scheme || host.hidden() || !allow(event, host.now())) return false;
    const name = SCHEME_PATCHES[scheme][event];
    const { buffer, done } = drawing(name);
    // The first moments of a theme with sounds: as soon as it is drawn.
    if (buffer) start(ready, PATCHES[name], event, buffer);
    else void done.then((made) => quietly(() => start(ready, PATCHES[name], event, made), undefined, event));
    return true;
  }

  /**
   * True when the sound was started, or a gesture's is about to be. `gesture`: the call is itself
   * inside a user gesture, so it may make the context.
   */
  function play(event: UiSoundEvent, { gesture = false }: { gesture?: boolean } = {}): boolean {
    if (!activeScheme() || host.hidden()) return false;
    const ready = gesture ? unlock() : context;
    if (!ready) return false;
    if (!UNASKED.has(event)) {
      heardPress = presses;
      // A plain button's click is what yields, so it claims nothing from the others.
      if (event !== "button-press") claims += 1;
    }
    if (ready.ctx.state === "running") return emit(ready, event);
    if (!gesture) return false;
    const since = host.now();
    const patience = event === "theme-on" ? LATE_GREETING_MS : LATE_MS;
    void ready.ctx.resume().then(() => {
      if (ready.ctx.state === "running" && host.now() - since < patience) emit(ready, event);
    });
    return true;
  }

  /** Once nothing may sound (the theme or the preference changed): the audio device is let go. */
  function rest(): void {
    if (context && !activeScheme()) void context.ctx.suspend();
  }

  /** A press of pointer or key: what sounds from now on answers it. */
  function input(): void {
    presses += 1;
  }

  /** Something is about to be said for this press: its plain click yields. */
  function claim(): void {
    claims += 1;
  }

  /**
   * A write the user's press started. It speaks when it resolves (`written`, or the failure's
   * sound), so the press's plain click yields and a dialog closing on it says nothing.
   */
  function writing(): number {
    writePress = presses;
    return presses;
  }

  /** It worked: said once per press, and not over what that press already said. */
  function written(press: number, event: "success" | "delete"): void {
    if (heardPress === press) return;
    if (play(event)) heardPress = press;
  }

  return {
    prepare,
    unlock: () => void unlock(),
    play,
    rest,
    input,
    claim,
    claims: () => claims,
    writing,
    written,
    wrote: () => writePress === presses,
    /** Whether the last press was already heard, or wrote and so will be. */
    answered: () => writePress === presses || heardPress === presses,
  };
}

const readScheme = themeStore((get) => oneOf("--ui-sounds", get("--ui-sounds"), UI_SOUND_SCHEMES));
/** The active theme's sound scheme. */
export const useUiSoundScheme = readScheme.use;

let preference = readInitialUiSounds();
/** The «Sounds» preference, mirrored here for callers outside React (the preferences provider writes it). */
export function setUiSoundsEnabled(on: boolean): void {
  preference = on;
}

export type UiSoundEngine = ReturnType<typeof createUiSoundEngine>;

declare global {
  interface Window {
    /** The top document's engine, which the About preview's frame plays through. */
    nwUiSoundEngine?: UiSoundEngine;
  }
}

/**
 * The page's engine as the framed preview uses it: what nobody's input asks for (`UNASKED`) and the
 * theme's greeting stay the page's to say, or each would be heard from both documents.
 */
export function previewUiSoundEngine(page: UiSoundEngine): UiSoundEngine {
  return {
    ...page,
    play: (event, options) => !UNASKED.has(event) && event !== "theme-on" && page.play(event, options),
  };
}

const pageEngine = IN_ABOUT_PREVIEW ? window.parent.nwUiSoundEngine : undefined;
const engine = pageEngine
  ? previewUiSoundEngine(pageEngine)
  : createUiSoundEngine({
      scheme: readScheme.get,
      enabled: () => preference,
      hidden: () => document.hidden,
      framed: () => window.self !== window.top,
      activating: () => navigator.userActivation?.isActive ?? true,
      now: () => performance.now(),
    });
if (typeof window !== "undefined" && window.self === window.top) window.nwUiSoundEngine = engine;

/** A sound is decoration: what fails in it is logged, and never replaces what called it. */
export function quietly<T>(run: () => T, otherwise: T, what = ""): T {
  try {
    return run();
  } catch (e) {
    console.error(`UI sound failed ${what}`, e);
    return otherwise;
  }
}

export const unlockUiSounds = (): void => quietly(engine.unlock, undefined);
export const restUiSounds = (): void => quietly(engine.rest, undefined);
export const playUiSound: typeof engine.play = (event, options) => quietly(() => engine.play(event, options), false, event);
export const prepareUiSounds = (): void => quietly(engine.prepare, undefined, "drawing the patches");
export const uiSoundInput = engine.input;
export const uiSoundClaims = engine.claims;
export const uiSoundWriting = engine.writing;
export const uiSoundPressWrote = engine.wrote;
export const uiSoundWritten = (press: number, event: "success" | "delete"): void => quietly(() => engine.written(press, event), undefined, event);

/**
 * A dialog's opening, said by the click that asks for it: for a page heavy enough that rendering
 * the dialog holds the sound back. The dialog then says nothing more (`playDialogOpened`); any
 * other opening is heard from the dialog itself.
 */
let openingHeard = false;
export function playDialogOpening(): void {
  openingHeard = playUiSound("dialog-open", { gesture: true });
}
export function playDialogOpened(): void {
  if (!openingHeard) playUiSound("dialog-open");
  openingHeard = false;
}
/** The next input: a click that opened nothing leaves nothing behind. */
export function forgetDialogOpening(): void {
  openingHeard = false;
}

/**
 * A dialog closed by its parent: after a Save or a Cancel, or by a navigation. It says so a task
 * later, once it is known what else the press does: a write speaks instead, and a link already has.
 */
export function playDialogClosedByApp(): void {
  engine.claim();
  window.setTimeout(() => {
    if (!engine.answered()) playUiSound("dialog-close");
  });
}

/**
 * For a notice heard once per browser session; the once is spent only when it was heard. True when
 * there is nothing left to say.
 */
export function playUiSoundOncePerSession(event: UiSoundEvent, id: string, options?: { gesture?: boolean }): boolean {
  return quietly(() => {
    if (readScheme.get() === "none") return false;
    const key = `nw-tracker.uiSounds.heard.${id}`;
    try {
      if (sessionStorage.getItem(key) != null) return true;
      if (!playUiSound(event, options)) return false;
      sessionStorage.setItem(key, "1");
      return true;
    } catch {
      /* ignore (blocked storage): the notice may sound again */
      return false;
    }
  }, false);
}
