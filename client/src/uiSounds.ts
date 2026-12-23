/**
 * The app's UI sounds, for a theme whose `--ui-sounds` trait names a scheme (`uiSoundPatches.ts`):
 * a small Web Audio synth and the rules of when it may be heard. Nothing sounds, and no
 * `AudioContext` is made, under a theme without sounds, with the preference off, in a framed copy
 * of the app, or before a user gesture (what happens then is dropped, never queued); a hidden
 * document is silent. The listeners are in `uiSoundListeners.ts`.
 */
import { oneOf, themeStore } from "./themeTraits";
import { PATCHES, SCHEME_PATCHES, UI_SOUND_SCHEMES, type Patch, type UiSoundEvent, type UiSoundScheme } from "./uiSoundPatches";
import { readInitialUiSounds } from "./uiSoundsPreference";

const MASTER_GAIN = 0.64;
export const MAX_SOUNDS_PER_SECOND = 4;
export const SAME_SOUND_GAP_MS = 80;
/**
 * From the call to the first sample. The context's clock moves a buffer at a time (about 5 ms), so
 * with less the first milliseconds of an attack are cut.
 */
const LEAD_S = 0.005;
/**
 * A gesture's sound still waiting for the context after this is dropped: a press answered late is
 * noise. The greeting of a theme switch may take its time (a cold context on a busy machine).
 */
const LATE_MS = 300;
const LATE_GREETING_MS = 3000;
/** Silence of an exponential ramp, which cannot reach zero. */
const FLOOR = 0.0001;

/** At most `MAX_SOUNDS_PER_SECOND` in any second, and one sound never twice within `SAME_SOUND_GAP_MS`. */
export function createRateLimiter(): (name: string, now: number) => boolean {
  let played: number[] = [];
  const last = new Map<string, number>();
  return (name, now) => {
    played = played.filter((t) => now - t < 1000);
    const previous = last.get(name);
    if (played.length >= MAX_SOUNDS_PER_SECOND || (previous !== undefined && now - previous < SAME_SOUND_GAP_MS)) return false;
    played.push(now);
    last.set(name, now);
    return true;
  };
}

const midiHz = (note: number) => 440 * Math.pow(2, (note - 69) / 12);

const noiseBuffers = new WeakMap<BaseAudioContext, Map<string, AudioBuffer>>();

/** The same noise every time (mulberry32), built once per context. */
function noiseBuffer(ctx: BaseAudioContext, seconds: number, seed: number): AudioBuffer {
  let built = noiseBuffers.get(ctx);
  if (!built) noiseBuffers.set(ctx, (built = new Map()));
  const key = `${seconds}|${seed}`;
  const known = built.get(key);
  if (known) return known;
  const buffer = ctx.createBuffer(1, Math.ceil(seconds * ctx.sampleRate), ctx.sampleRate);
  const out = buffer.getChannelData(0);
  let a = seed >>> 0;
  for (let i = 0; i < out.length; i++) {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    out[i] = ((x ^ (x >>> 14)) >>> 0) / 2147483648 - 1;
  }
  built.set(key, buffer);
  return buffer;
}

const noiseSeed = (burst: number) => 1234 + burst;

/** Builds every patch's noise ahead of its first play. */
function warmNoise(ctx: BaseAudioContext): void {
  for (const patch of Object.values(PATCHES) as Patch[]) (patch.noise ?? []).forEach(([, length], i) => noiseBuffer(ctx, length, noiseSeed(i)));
}

/** Draws a patch into a context, starting at `t0` (the context's clock). */
export function schedulePatch(ctx: BaseAudioContext, dest: AudioNode, p: Patch, t0: number): void {
  const bus = ctx.createGain();
  bus.gain.value = p.gain;
  // The patch's own filters, between its bus and the output.
  let out: AudioNode = bus;
  for (const [type, hz] of [["lowpass", p.lowpass], ["highpass", p.highpass]] as const) {
    if (!hz) continue;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = hz;
    out.connect(filter);
    out = filter;
  }
  out.connect(dest);
  for (const v of p.voices ?? []) {
    const [attack, decay, sustain, release] = v.env;
    for (const [note, at, length] of v.notes) {
      const start = t0 + at;
      const hz = midiHz(note);
      const peak = v.level ?? 1;
      const fall = Math.min(decay, Math.max(length - attack, 0.001));
      const held = Math.max(peak * Math.pow(Math.max(sustain, FLOOR), fall / decay), FLOOR);
      const amp = ctx.createGain();
      amp.gain.setValueAtTime(0, 0);
      amp.gain.setValueAtTime(FLOOR, start);
      amp.gain.linearRampToValueAtTime(peak, start + Math.min(attack, length));
      amp.gain.exponentialRampToValueAtTime(held, start + Math.min(attack, length) + fall);
      amp.gain.setValueAtTime(held, start + Math.max(length, attack + fall));
      const off = start + Math.max(length, attack + fall) + release;
      amp.gain.exponentialRampToValueAtTime(FLOOR, off);
      amp.gain.linearRampToValueAtTime(0, off + 0.005);
      amp.connect(bus);
      const carrier = ctx.createOscillator();
      carrier.type = v.wave;
      carrier.frequency.value = hz;
      carrier.connect(amp);
      if (v.fm) {
        // The modulator's depth decays, so the attack is the bright part.
        const [ratio, index] = v.fm;
        const modulator = ctx.createOscillator();
        const depth = ctx.createGain();
        modulator.frequency.value = hz * ratio;
        depth.gain.setValueAtTime(index * hz * ratio, start);
        depth.gain.exponentialRampToValueAtTime(index * hz * ratio * 0.15, off);
        modulator.connect(depth);
        depth.connect(carrier.frequency);
        modulator.start(start);
        modulator.stop(off + 0.01);
      }
      carrier.start(start);
      carrier.stop(off + 0.01);
    }
  }
  (p.noise ?? []).forEach(([at, length, type, hz, q, level, attack], i) => {
    const start = t0 + at;
    const source = ctx.createBufferSource();
    source.buffer = noiseBuffer(ctx, length, noiseSeed(i));
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = hz;
    filter.Q.value = q;
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0, 0);
    amp.gain.setValueAtTime(FLOOR, start);
    amp.gain.linearRampToValueAtTime(level, start + Math.min(attack, length / 2));
    amp.gain.exponentialRampToValueAtTime(FLOOR, start + length - 0.001);
    amp.gain.linearRampToValueAtTime(0, start + length);
    source.connect(filter);
    filter.connect(amp);
    amp.connect(bus);
    source.start(start);
  });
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
  const activeScheme = () => {
    const scheme = host.scheme();
    return scheme === "none" || !host.enabled() || host.framed() ? null : scheme;
  };

  /** Call from a user gesture: makes the context, or wakes it. */
  function unlock() {
    if (!activeScheme()) return null;
    // An event that activates nothing would make a context that cannot run.
    if (!host.activating()) return context;
    if (!context) {
      const ctx = new AudioContext({ latencyHint: "interactive" });
      const master = ctx.createGain();
      master.gain.value = MASTER_GAIN;
      master.connect(ctx.destination);
      context = { ctx, master };
      warmNoise(ctx);
    }
    if (context.ctx.state !== "running") void context.ctx.resume();
    return context;
  }

  function emit({ ctx, master }: { ctx: AudioContext; master: GainNode }, event: UiSoundEvent): boolean {
    const scheme = activeScheme();
    if (!scheme || host.hidden()) return false;
    const name = SCHEME_PATCHES[scheme][event];
    if (!allow(name, host.now())) return false;
    schedulePatch(ctx, master, PATCHES[name], ctx.currentTime + LEAD_S);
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
    if (ready.ctx.state === "running") return emit(ready, event);
    if (!gesture) return false;
    const asked = host.now();
    const patience = event === "theme-on" ? LATE_GREETING_MS : LATE_MS;
    void ready.ctx.resume().then(() => {
      if (ready.ctx.state === "running" && host.now() - asked < patience) emit(ready, event);
    });
    return true;
  }

  /** Once nothing may sound (the theme or the preference changed): the audio device is let go. */
  function rest(): void {
    if (context && !activeScheme()) void context.ctx.suspend();
  }

  return { unlock: () => void unlock(), play, rest };
}

const readScheme = themeStore((get) => oneOf("--ui-sounds", get("--ui-sounds"), UI_SOUND_SCHEMES));
/** The active theme's sound scheme. */
export const useUiSoundScheme = readScheme.use;

let preference = readInitialUiSounds();
/** The «Sounds» preference, mirrored here for callers outside React (the preferences provider writes it). */
export function setUiSoundsEnabled(on: boolean): void {
  preference = on;
}

const engine = createUiSoundEngine({
  scheme: readScheme.get,
  enabled: () => preference,
  hidden: () => document.hidden,
  framed: () => window.self !== window.top,
  activating: () => navigator.userActivation?.isActive ?? true,
  now: () => performance.now(),
});

/** A sound is decoration: what fails in it is logged, and never replaces what called it. */
export function quietly<T>(run: () => T, otherwise: T): T {
  try {
    return run();
  } catch (e) {
    console.error("UI sound failed", e);
    return otherwise;
  }
}

export const unlockUiSounds = (): void => quietly(engine.unlock, undefined);
export const restUiSounds = (): void => quietly(engine.rest, undefined);
export const playUiSound: typeof engine.play = (event, options) => quietly(() => engine.play(event, options), false);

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
