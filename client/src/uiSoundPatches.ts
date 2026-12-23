/**
 * The UI sounds as plain data (synthesised by `uiSounds.ts`; no audio files), and the schemes a
 * theme's `--ui-sounds` trait names: which patch each event plays.
 */

/** MIDI note (a fraction tunes a struck sound's inharmonic partials), start and length in seconds. */
export type Note = readonly [note: number, at: number, length: number];

export type Voice = {
  wave: OscillatorType;
  /** Attack, decay, sustain (a level, 0–1) and release; times in seconds. */
  env: readonly [attack: number, decay: number, sustain: number, release: number];
  notes: readonly Note[];
  /** 2-operator FM: the modulator's frequency as a ratio of the note's, its depth, and the seconds the depth takes to fall (the whole note when unset). */
  fm?: readonly [ratio: number, index: number, depthDecay?: number];
  /** Peak of this voice (1 when unset). */
  level?: number;
};

/** A filtered burst of noise. */
export type Burst = readonly [at: number, length: number, filter: BiquadFilterType, hz: number, q: number, level: number, attack: number];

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
  /** «Crossing tick, dark» (button NLd). */
  button: {
    gain: 1.76,
    vary: [18, 1],
    highpass: 350,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[76, 0, 0.03]], level: 0.09 },
    ],
    noise: [
      [0, 0.032, "bandpass", 950, 7, 1, 0.002],
      [0, 0.032, "bandpass", 1083, 7, 0.85, 0.002],
      [0, 0.032, "bandpass", 1292, 7, 0.7, 0.002],
    ],
  },
  /** «Knock, rounder» (link NL). */
  link: {
    gain: 1.25,
    vary: [18, 1],
    highpass: 900,
    lowpass: 9500,
    noise: [
      [0, 0.032, "bandpass", 2535, 9, 0.9, 0.0025],
      [0, 0.032, "bandpass", 2964, 9, 1, 0.0025],
      [0, 0.032, "bandpass", 3432, 9, 0.75, 0.0025],
      [0, 0.022, "bandpass", 5070, 0.8, 0.22, 0.0025],
    ],
  },
  /** «Two ticks up, dark» (expand NLd). */
  expand: {
    gain: 1.09,
    vary: [18, 1],
    highpass: 350,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[74, 0, 0.03]], level: 0.09 },
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[78, 0.086, 0.03]], level: 0.063 },
    ],
    noise: [
      [0, 0.032, "bandpass", 850, 7, 1, 0.002],
      [0, 0.032, "bandpass", 969, 7, 0.85, 0.002],
      [0, 0.032, "bandpass", 1156, 7, 0.7, 0.002],
      [0.086, 0.032, "bandpass", 1080, 7, 0.7, 0.002],
      [0.086, 0.032, "bandpass", 1231, 7, 0.595, 0.002],
      [0.086, 0.032, "bandpass", 1469, 7, 0.49, 0.002],
    ],
  },
  /** «Two ticks down, dark» (collapse NLd). */
  collapse: {
    gain: 1.01,
    vary: [18, 1],
    highpass: 350,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[78, 0, 0.03]], level: 0.09 },
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[74, 0.086, 0.03]], level: 0.063 },
    ],
    noise: [
      [0, 0.032, "bandpass", 1080, 7, 1, 0.002],
      [0, 0.032, "bandpass", 1231, 7, 0.85, 0.002],
      [0, 0.032, "bandpass", 1469, 7, 0.7, 0.002],
      [0.086, 0.032, "bandpass", 850, 7, 0.7, 0.002],
      [0.086, 0.032, "bandpass", 969, 7, 0.595, 0.002],
      [0.086, 0.032, "bandpass", 1156, 7, 0.49, 0.002],
    ],
  },
  /** «Tick in» (open NLd2). */
  open: {
    gain: 1.14,
    highpass: 350,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.06, 0.001, 0.008], notes: [[76, 0, 0.06]], level: 0.18 },
    ],
    noise: [
      [0, 0.05, "bandpass", 1000, 7, 1, 0.002],
      [0, 0.05, "bandpass", 1140, 7, 0.85, 0.002],
      [0, 0.05, "bandpass", 1360, 7, 0.7, 0.002],
    ],
  },
  /** «Ticks out» (close NLd2). */
  close: {
    gain: 1.36,
    highpass: 350,
    lowpass: 1900,
    voices: [
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[71, 0, 0.03]], level: 0.165 },
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[71, 0.086, 0.03]], level: 0.14 },
    ],
    noise: [
      [0, 0.032, "bandpass", 800, 7, 1, 0.002],
      [0, 0.032, "bandpass", 912, 7, 0.85, 0.002],
      [0, 0.032, "bandpass", 1088, 7, 0.7, 0.002],
      [0.086, 0.032, "bandpass", 800, 7, 0.85, 0.002],
      [0.086, 0.032, "bandpass", 912, 7, 0.722, 0.002],
      [0.086, 0.032, "bandpass", 1088, 7, 0.595, 0.002],
    ],
  },
  /** «One bell, left to ring» (notify NL2). */
  notify: {
    gain: 0.11,
    highpass: 250,
    lowpass: 4000,
    voices: [
      { wave: "sine", env: [0.006, 1.3, 0.001, 0.02], notes: [[71, 0, 1.3]] },
      { wave: "sine", env: [0.006, 1.014, 0.001, 0.02], notes: [[88.131, 0, 1.014]], level: 0.5 },
      { wave: "sine", env: [0.006, 0.468, 0.001, 0.02], notes: [[97.975, 0, 0.468]], level: 0.1 },
    ],
    noise: [
      [0, 0.006, "bandpass", 1600, 1.4, 0.15, 0.0005],
    ],
  },
  /** «Two hard ticks» (refused NL2). */
  refused: {
    gain: 1.3,
    highpass: 300,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.05, 0.001, 0.008], notes: [[71, 0, 0.05]], level: 0.21 },
      { wave: "sine", env: [0.002, 0.05, 0.001, 0.008], notes: [[71, 0.086, 0.05]], level: 0.21 },
    ],
    noise: [
      [0, 0.05, "bandpass", 760, 7, 1, 0.002],
      [0, 0.05, "bandpass", 866, 7, 0.85, 0.002],
      [0, 0.05, "bandpass", 1034, 7, 0.7, 0.002],
      [0.086, 0.05, "bandpass", 760, 7, 1, 0.002],
      [0.086, 0.05, "bandpass", 866, 7, 0.85, 0.002],
      [0.086, 0.05, "bandpass", 1034, 7, 0.7, 0.002],
    ],
  },
  /** «High low high, struck» (error NL2). */
  error: {
    gain: 0.785,
    highpass: 250,
    lowpass: 3000,
    voices: [
      { wave: "sine", env: [0.002, 0.07, 0.001, 0.008], notes: [[83, 0, 0.07]], level: 0.36 },
      { wave: "sine", env: [0.002, 0.07, 0.001, 0.008], notes: [[64, 0.086, 0.07]], level: 0.36 },
      { wave: "sine", env: [0.002, 0.07, 0.001, 0.008], notes: [[83, 0.172, 0.07]], level: 0.36 },
    ],
    noise: [
      [0, 0.04, "bandpass", 1500, 7, 0.6, 0.002],
      [0, 0.04, "bandpass", 1710, 7, 0.51, 0.002],
      [0, 0.04, "bandpass", 2040, 7, 0.42, 0.002],
      [0.086, 0.04, "bandpass", 600, 7, 0.6, 0.002],
      [0.086, 0.04, "bandpass", 684, 7, 0.51, 0.002],
      [0.086, 0.04, "bandpass", 816, 7, 0.42, 0.002],
      [0.172, 0.04, "bandpass", 1500, 7, 0.6, 0.002],
      [0.172, 0.04, "bandpass", 1710, 7, 0.51, 0.002],
      [0.172, 0.04, "bandpass", 2040, 7, 0.42, 0.002],
    ],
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
  /** «One burst, dark» (rows NLd). */
  rows: {
    gain: 0.706,
    vary: [18, 1],
    highpass: 350,
    lowpass: 1500,
    voices: [
      { wave: "sine", env: [0.004, 0.03, 0.001, 0.008], notes: [[71, 0, 0.03]], level: 0.15 },
      { wave: "sine", env: [0.004, 0.03, 0.001, 0.008], notes: [[71, 0.086, 0.03]], level: 0.128 },
      { wave: "sine", env: [0.004, 0.03, 0.001, 0.008], notes: [[71, 0.172, 0.03]], level: 0.105 },
    ],
    noise: [
      [0, 0.032, "bandpass", 760, 7, 1, 0.004],
      [0, 0.032, "bandpass", 866, 7, 0.85, 0.004],
      [0, 0.032, "bandpass", 1034, 7, 0.7, 0.004],
      [0.086, 0.032, "bandpass", 760, 7, 0.85, 0.004],
      [0.086, 0.032, "bandpass", 866, 7, 0.722, 0.004],
      [0.086, 0.032, "bandpass", 1034, 7, 0.595, 0.004],
      [0.172, 0.032, "bandpass", 760, 7, 0.7, 0.004],
      [0.172, 0.032, "bandpass", 866, 7, 0.595, 0.004],
      [0.172, 0.032, "bandpass", 1034, 7, 0.49, 0.004],
    ],
  },
  /** «One tick, on, dark» (toggleOn NLd). */
  toggleOn: {
    gain: 1.51,
    vary: [18, 1],
    highpass: 350,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[81, 0, 0.03]], level: 0.09 },
    ],
    noise: [
      [0, 0.032, "bandpass", 1150, 7, 1, 0.002],
      [0, 0.032, "bandpass", 1311, 7, 0.85, 0.002],
      [0, 0.032, "bandpass", 1564, 7, 0.7, 0.002],
    ],
  },
  /** «Two ticks, off, dark» (toggleOff NLd). */
  toggleOff: {
    gain: 1.35,
    vary: [18, 1],
    highpass: 350,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[74, 0, 0.03]], level: 0.09 },
      { wave: "sine", env: [0.002, 0.03, 0.001, 0.008], notes: [[74, 0.086, 0.03]], level: 0.072 },
    ],
    noise: [
      [0, 0.032, "bandpass", 850, 7, 1, 0.002],
      [0, 0.032, "bandpass", 969, 7, 0.85, 0.002],
      [0, 0.032, "bandpass", 1156, 7, 0.7, 0.002],
      [0.086, 0.032, "bandpass", 850, 7, 0.8, 0.002],
      [0.086, 0.032, "bandpass", 969, 7, 0.68, 0.002],
      [0.086, 0.032, "bandpass", 1156, 7, 0.56, 0.002],
    ],
  },
  /** «One small bell» (success NL2). */
  success: {
    gain: 0.152,
    highpass: 250,
    lowpass: 4000,
    voices: [
      { wave: "sine", env: [0.006, 0.3, 0.001, 0.02], notes: [[81, 0, 0.3]] },
      { wave: "sine", env: [0.006, 0.234, 0.001, 0.02], notes: [[98.131, 0, 0.234]], level: 0.5 },
      { wave: "sine", env: [0.006, 0.108, 0.001, 0.02], notes: [[107.975, 0, 0.108]], level: 0.1 },
    ],
    noise: [
      [0, 0.005, "bandpass", 2000, 1.4, 0.12, 0.0005],
    ],
  },
  /** «Ticks away» (delete NL). */
  delete: {
    gain: 1.47,
    highpass: 250,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.002, 0.06, 0.001, 0.008], notes: [[76, 0, 0.06]], level: 0.21 },
      { wave: "sine", env: [0.002, 0.06, 0.001, 0.008], notes: [[64, 0.086, 0.06]], level: 0.21 },
    ],
    noise: [
      [0, 0.045, "bandpass", 1000, 7, 1, 0.002],
      [0, 0.045, "bandpass", 1140, 7, 0.85, 0.002],
      [0, 0.045, "bandpass", 1360, 7, 0.7, 0.002],
      [0.086, 0.045, "bandpass", 560, 7, 1, 0.002],
      [0.086, 0.045, "bandpass", 638, 7, 0.85, 0.002],
      [0.086, 0.045, "bandpass", 762, 7, 0.7, 0.002],
    ],
  },
  /** «Light tick, dark» (dragStart NLd). */
  dragStart: {
    gain: 1.45,
    vary: [18, 1],
    highpass: 350,
    lowpass: 2200,
    voices: [
      { wave: "sine", env: [0.003, 0.024, 0.001, 0.008], notes: [[83, 0, 0.024]], level: 0.09 },
    ],
    noise: [
      [0, 0.026, "bandpass", 1250, 7, 1, 0.003],
      [0, 0.026, "bandpass", 1425, 7, 0.85, 0.003],
      [0, 0.026, "bandpass", 1700, 7, 0.7, 0.003],
    ],
  },
  /** «Seated tick, dark» (drop NLd). */
  drop: {
    gain: 1.13,
    vary: [18, 1],
    highpass: 350,
    lowpass: 1700,
    voices: [
      { wave: "sine", env: [0.002, 0.04, 0.001, 0.008], notes: [[71, 0, 0.04]], level: 0.24 },
    ],
    noise: [
      [0, 0.032, "bandpass", 720, 7, 1, 0.002],
      [0, 0.032, "bandpass", 821, 7, 0.85, 0.002],
      [0, 0.032, "bandpass", 979, 7, 0.7, 0.002],
    ],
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
