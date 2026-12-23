/**
 * The UI sounds as plain data (synthesised by `uiSounds.ts`; no audio files), and the schemes a
 * theme's `--ui-sounds` trait names: which patch each event plays.
 */

/** MIDI note, start and length in seconds. */
export type Note = readonly [note: number, at: number, length: number];

export type Voice = {
  wave: OscillatorType;
  /** Attack, decay, sustain (a level, 0–1) and release; times in seconds. */
  env: readonly [attack: number, decay: number, sustain: number, release: number];
  notes: readonly Note[];
  /** 2-operator FM: the modulator's frequency as a ratio of the note's, its depth, and the seconds the depth takes to fall (the whole note when unset). */
  fm?: readonly [ratio: number, index: number, depthDecay?: number];
  /** The pitch starts at this note and reaches the written one in so many seconds. */
  glide?: readonly [from: number, seconds: number];
  /** Peak of this voice (1 when unset). */
  level?: number;
};

/** A filtered burst of noise; with `toHz` the filter sweeps there over its length. */
export type Burst = readonly [at: number, length: number, filter: BiquadFilterType, hz: number, q: number, level: number, attack: number, toHz?: number];

export type Patch = {
  gain: number;
  voices?: readonly Voice[];
  noise?: readonly Burst[];
  /** A lowpass over the whole patch, in Hz. */
  lowpass?: number;
  /** A highpass over the whole patch, in Hz. */
  highpass?: number;
  /** A short feedback delay, drawn into the buffer. */
  room?: readonly [delay: number, feedback: number, wet: number, lowpassHz: number];
  /** Random detune and level of each play, so a sound heard often is not heard the same (cents, dB). */
  vary?: readonly [cents: number, db: number];
};

/** How long the room rings after the last sound: until it is 30 dB down. */
function roomTail({ room }: Patch): number {
  if (!room) return 0;
  const [delay, feedback] = room;
  return delay * (1 + Math.ceil(Math.log(0.03) / Math.log(Math.max(feedback, 0.01))));
}

/** Seconds from the first sample to the last. */
export function patchDuration(p: Patch): number {
  let end = 0;
  for (const v of p.voices ?? []) {
    const [attack, decay, , release] = v.env;
    for (const [, at, length] of v.notes) end = Math.max(end, at + Math.max(length, attack + Math.min(decay, Math.max(length - attack, 0.001))) + release + 0.005);
  }
  for (const [at, length] of p.noise ?? []) end = Math.max(end, at + length);
  return end + roomTail(p);
}

/**
 * One patch per action, as picked by ear. Each is levelled to its class by how often it is heard
 * (A-weighted: quiet, frequent, medium, rare), so none is re-levelled alone.
 */
export const PATCHES = {
  /** «PCM click» (button B). */
  button: {
    gain: 1.26,
    vary: [18, 1],
    noise: [
      [0, 0.005, "bandpass", 3000, 2.2, 1, 0.0005],
      [0.009, 0.008, "bandpass", 1500, 3, 0.75, 0.0005],
    ],
    voices: [
      { wave: "sine", env: [0.0015, 0.012, 0.001, 0.006], notes: [[81, 0.009, 0.012]], level: 0.25 },
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Page flick, felt» (link B3). */
  link: {
    gain: 1.28,
    vary: [18, 1],
    highpass: 500,
    lowpass: 1600,
    noise: [
      [0, 0.007, "bandpass", 1700, 1.4, 0.45, 0.003],
      [0.006, 0.038, "bandpass", 1600, 1.2, 0.8, 0.012, 4800],
    ],
  },
  /** «Rubber-dome key» (expand R5). */
  expand: {
    gain: 0.452,
    vary: [18, 1],
    highpass: 300,
    lowpass: 3200,
    voices: [
      { wave: "sine", env: [0.001, 0.02, 0.001, 0.006], notes: [[74, 0, 0.02]], level: 0.5, glide: [81, 0.006] },
    ],
    noise: [
      [0, 0.016, "bandpass", 1400, 0.9, 1, 0.002],
    ],
  },
  /** «Rubber-dome key» (collapse R5). */
  collapse: {
    gain: 0.379,
    vary: [18, 1],
    highpass: 300,
    lowpass: 2000,
    voices: [
      { wave: "sine", env: [0.001, 0.026, 0.001, 0.006], notes: [[69, 0, 0.026]], level: 0.65, glide: [76, 0.006] },
    ],
    noise: [
      [0, 0.02, "bandpass", 800, 0.9, 1, 0.003],
    ],
  },
  /** «Window bloom» (open A). */
  open: {
    gain: 0.207,
    room: [0.031, 0.3, 0.22, 4500],
    voices: [
      { wave: "sine", env: [0.0015, 0.085, 0.001, 0.02], notes: [[74, 0, 0.065], [81, 0.05, 0.09]], fm: [2, 0.8, 0.03] },
    ],
    noise: [
      [0, 0.085, "bandpass", 900, 1.2, 0.35, 0.045, 3600],
      [0.05, 0.004, "bandpass", 3600, 1.4, 0.25, 0.0005],
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Window fold» (close A). */
  close: {
    gain: 0.238,
    room: [0.027, 0.22, 0.16, 4000],
    voices: [
      { wave: "sine", env: [0.0015, 0.065, 0.001, 0.018], notes: [[81, 0, 0.045], [74, 0.038, 0.07]], fm: [2, 0.8, 0.025] },
    ],
    noise: [
      [0, 0.004, "bandpass", 3200, 1.4, 0.3, 0.0005],
      [0.004, 0.075, "bandpass", 3600, 1.2, 0.3, 0.012, 900],
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Hello bells» (notify A). */
  notify: {
    gain: 0.188,
    room: [0.037, 0.2, 0.18, 5000],
    voices: [
      { wave: "sine", env: [0.0015, 0.17, 0.001, 0.035], notes: [[78, 0, 0.09], [83, 0.085, 0.17]], fm: [1, 1.1, 0.05] },
      { wave: "sine", env: [0.0015, 0.07, 0.001, 0.012], notes: [[90, 0, 0.04], [95, 0.085, 0.07]], level: 0.22 },
    ],
    noise: [
      [0, 0.004, "bandpass", 4200, 1.4, 0.2, 0.0005],
      [0.085, 0.004, "bandpass", 4200, 1.4, 0.2, 0.0005],
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Glass tink» (refused B). */
  refused: {
    gain: 0.176,
    room: [0.029, 0.2, 0.15, 6000],
    voices: [
      { wave: "sine", env: [0.0015, 0.17, 0.001, 0.04], notes: [[81, 0, 0.17], [83, 0, 0.17]], fm: [3, 0.9, 0.04] },
    ],
    noise: [
      [0, 0.004, "bandpass", 3800, 1.4, 0.4, 0.0005],
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Three steps» (error B). */
  error: {
    gain: 0.181,
    room: [0.033, 0.2, 0.14, 4000],
    voices: [
      { wave: "sine", env: [0.0015, 0.18, 0.001, 0.04], notes: [[83, 0, 0.08], [81, 0.09, 0.09], [76, 0.2, 0.18]], fm: [1, 1.4, 0.08] },
      { wave: "sine", env: [0.0015, 0.18, 0.001, 0.04], notes: [[71, 0, 0.08], [69, 0.09, 0.09], [64, 0.2, 0.18]], level: 0.6 },
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Wake up» (theme A). */
  theme: {
    gain: 0.106,
    room: [0.047, 0.32, 0.22, 5000],
    voices: [
      { wave: "sine", env: [0.0015, 0.4, 0.001, 0.09], notes: [[74, 0, 0.2], [81, 0.1, 0.2], [83, 0.2, 0.22], [88, 0.38, 0.24]], fm: [1, 1.2, 0.09] },
      { wave: "sine", env: [0.0015, 0.55, 0.001, 0.12], notes: [[81, 0.6, 0.45], [88, 0.6, 0.45]], fm: [2, 0.6, 0.15] },
      { wave: "sine", env: [0.02, 0.55, 0.001, 0.12], notes: [[74, 0.6, 0.45]], level: 0.6 },
      { wave: "sine", env: [0.0015, 0.25, 0.001, 0.012], notes: [[93, 0.62, 0.25]], fm: [3, 0.6, 0.05], level: 0.16 },
    ],
    noise: [
      [0, 0.004, "bandpass", 4200, 1.4, 0.15, 0.0005],
      [0.1, 0.004, "bandpass", 4200, 1.4, 0.15, 0.0005],
      [0.2, 0.004, "bandpass", 4200, 1.4, 0.15, 0.0005],
      [0.38, 0.004, "bandpass", 4200, 1.4, 0.15, 0.0005],
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Muted drops» (rows M). */
  rows: {
    gain: 0.104,
    vary: [18, 1],
    highpass: 350,
    lowpass: 2000,
    voices: [
      { wave: "sine", env: [0.008, 0.04, 0.001, 0.01], notes: [[71, 0, 0.04]] },
      { wave: "sine", env: [0.008, 0.07, 0.001, 0.01], notes: [[74, 0.055, 0.07]] },
    ],
  },
  /** «Damped switch up» (toggleOn M). */
  toggleOn: {
    gain: 0.174,
    vary: [18, 1],
    highpass: 350,
    lowpass: 1900,
    voices: [
      { wave: "sine", env: [0.003, 0.018, 0.001, 0.01], notes: [[76, 0, 0.018]] },
      { wave: "sine", env: [0.003, 0.028, 0.001, 0.01], notes: [[81, 0.024, 0.028]] },
    ],
    noise: [
      [0, 0.008, "bandpass", 1100, 1.4, 0.35, 0.0025],
    ],
  },
  /** «Damped switch down» (toggleOff M). */
  toggleOff: {
    gain: 0.174,
    vary: [18, 1],
    highpass: 350,
    lowpass: 1700,
    voices: [
      { wave: "sine", env: [0.003, 0.018, 0.001, 0.01], notes: [[81, 0, 0.018]] },
      { wave: "sine", env: [0.003, 0.028, 0.001, 0.01], notes: [[76, 0.024, 0.028]] },
    ],
    noise: [
      [0, 0.008, "bandpass", 800, 1.4, 0.35, 0.0025],
    ],
  },
  /** «Coin-free chime» (success B). */
  success: {
    gain: 0.169,
    voices: [
      { wave: "triangle", env: [0.0015, 0.2, 0.001, 0.04], notes: [[88, 0, 0.055], [95, 0.06, 0.2]] },
      { wave: "sine", env: [0.0015, 0.15, 0.001, 0.012], notes: [[83, 0.06, 0.15]], level: 0.35 },
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Toss» (delete A). */
  delete: {
    gain: 0.371,
    noise: [
      [0, 0.13, "bandpass", 4000, 1.3, 0.8, 0.02, 700],
      [0.12, 0.02, "bandpass", 900, 1.5, 0.8, 0.0005],
    ],
    voices: [
      { wave: "sine", env: [0.0015, 0.08, 0.001, 0.012], notes: [[76, 0.12, 0.08]], fm: [1, 1.2, 0.03], glide: [83, 0.04] },
    ],
    highpass: 220,
    lowpass: 10000,
  },
  /** «Soft lift» (dragStart M). */
  dragStart: {
    gain: 0.244,
    vary: [18, 1],
    highpass: 350,
    lowpass: 1900,
    voices: [
      { wave: "sine", env: [0.004, 0.035, 0.001, 0.01], notes: [[74, 0, 0.035]], glide: [69, 0.006] },
    ],
    noise: [
      [0, 0.012, "bandpass", 1000, 1.2, 0.35, 0.004],
    ],
  },
  /** «Seat» (drop B). */
  drop: {
    gain: 1.01,
    vary: [18, 1],
    noise: [
      [0, 0.005, "bandpass", 2800, 2.5, 1, 0.0005],
      [0.012, 0.012, "bandpass", 1300, 2.5, 1, 0.0005],
    ],
    voices: [
      { wave: "sine", env: [0.0015, 0.025, 0.001, 0.012], notes: [[74, 0.012, 0.025]], level: 0.3 },
    ],
    highpass: 220,
    lowpass: 10000,
  },
} as const satisfies Record<string, Patch>;

export type PatchName = keyof typeof PATCHES;

/** The values of `--ui-sounds` (`styles/tokens.css`); the first is silence. */
export const UI_SOUND_SCHEMES = ["none", "win95"] as const;
export type UiSoundScheme = (typeof UI_SOUND_SCHEMES)[number];

export type UiSoundEvent =
  | "button-press"
  | "link-press"
  | "expand"
  | "collapse"
  | "toggle-on"
  | "toggle-off"
  | "dialog-open"
  | "dialog-close"
  | "dialog-refused"
  | "drag-start"
  | "drop"
  | "success"
  | "delete"
  | "error"
  | "notification"
  | "rows-arrived"
  | "theme-on";

export const SCHEME_PATCHES: Record<Exclude<UiSoundScheme, "none">, Record<UiSoundEvent, PatchName>> = {
  win95: {
    "button-press": "button",
    "link-press": "link",
    expand: "expand",
    collapse: "collapse",
    "toggle-on": "toggleOn",
    "toggle-off": "toggleOff",
    "dialog-open": "open",
    "dialog-close": "close",
    "dialog-refused": "refused",
    "drag-start": "dragStart",
    drop: "drop",
    success: "success",
    delete: "delete",
    error: "error",
    notification: "notify",
    "rows-arrived": "rows",
    "theme-on": "theme",
  },
};
