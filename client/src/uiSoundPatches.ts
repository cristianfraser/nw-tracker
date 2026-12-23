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
  /** 2-operator FM: the modulator's frequency as a ratio of the note's, and its depth. */
  fm?: readonly [ratio: number, index: number];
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
  /** A highpass over the whole patch, in Hz: FM at a ratio of 1 leaves a constant offset. */
  highpass?: number;
};

/** Seconds from the first sample to the last. */
export function patchDuration(p: Patch): number {
  let end = 0;
  for (const v of p.voices ?? []) for (const [, at, length] of v.notes) end = Math.max(end, at + length + v.env[3] + 0.005);
  for (const [at, length] of p.noise ?? []) end = Math.max(end, at + length);
  return end;
}

/** The same patch `factor` times as long (pitches and levels unchanged). */
export function stretchPatch(p: Patch, factor: number): Patch {
  return {
    ...p,
    voices: p.voices?.map((v) => ({
      ...v,
      env: [v.env[0] * factor, v.env[1] * factor, v.env[2], v.env[3] * factor] as const,
      notes: v.notes.map(([note, at, length]) => [note, at * factor, length * factor] as const),
    })),
    noise: p.noise?.map(([at, length, type, hz, q, level, attack]) => [at * factor, length * factor, type, hz, q, level, attack * factor] as const),
  };
}

const MORNING_PAD: Patch = {
  gain: 0.097,
  highpass: 40,
  voices: [
    { wave: "sine", env: [0.02, 0.9, 0.55, 0.6], notes: [[50, 0, 1.7], [57, 0.1, 1.6], [64, 0.25, 1.5]], fm: [1, 0.8] },
    { wave: "sine", env: [0.004, 0.6, 0.2, 0.3], notes: [[74, 0.35, 0.3], [78, 0.6, 0.3], [81, 0.85, 0.3], [76, 1.15, 0.9]], fm: [3, 0.7], level: 0.7 },
    { wave: "sine", env: [0.15, 0.6, 0.5, 0.45], notes: [[66, 1.45, 0.6], [69, 1.45, 0.6], [74, 1.45, 0.6]], fm: [2, 0.4], level: 0.6 },
  ],
};

/** The gains level the patches by ear's measure: their loudest 10 ms are within 6 dB of each other. */
export const PATCHES = {
  buttonTick: { gain: 1.4, noise: [[0, 0.012, "bandpass", 2600, 1.2, 1, 0.001]] },
  clickDownRelay: { gain: 1.92, noise: [[0, 0.004, "bandpass", 4200, 3, 1, 0.001], [0.007, 0.008, "bandpass", 1500, 2, 0.6, 0.001]] },
  expandStepUp: { gain: 0.21, voices: [{ wave: "triangle", env: [0.002, 0.14, 0.001, 0.04], notes: [[67, 0, 0.03], [74, 0.035, 0.04]] }] },
  collapseStepDown: { gain: 0.203, voices: [{ wave: "triangle", env: [0.002, 0.14, 0.001, 0.04], notes: [[74, 0, 0.03], [67, 0.035, 0.04]] }] },
  expandPaper: { gain: 1.08, noise: [[0, 0.05, "bandpass", 1200, 0.8, 1, 0.002], [0.045, 0.01, "bandpass", 3000, 2, 0.8, 0.001]] },
  collapsePaper: { gain: 1.1, noise: [[0, 0.012, "bandpass", 3000, 2, 0.8, 0.001], [0.008, 0.05, "bandpass", 900, 0.8, 1, 0.004]] },
  brightDing: { gain: 0.188, voices: [{ wave: "sine", env: [0.003, 0.5, 0.001, 0.12], notes: [[81, 0, 0.45]], fm: [3, 1.4] }] },
  dullBonk: { gain: 0.204, voices: [{ wave: "sine", env: [0.002, 0.2, 0.001, 0.08], notes: [[57, 0, 0.22]], fm: [1.41, 2.2] }] },
  lowCluster: {
    gain: 0.109,
    voices: [{ wave: "sine", env: [0.005, 0.45, 0.2, 0.2], notes: [[50, 0, 0.5], [53, 0, 0.5], [56, 0, 0.5]], fm: [1, 2] }],
    noise: [[0, 0.03, "bandpass", 600, 0.8, 0.5, 0.001]],
    lowpass: 2600,
    highpass: 40,
  },
  /** The morning pad, shortened to fit 1.5 s. */
  shortMorningPad: stretchPatch(MORNING_PAD, 0.55),
} as const satisfies Record<string, Patch>;

export type PatchName = keyof typeof PATCHES;

export type UiSoundEvent =
  | "button-press" | "link-press"
  | "rows-arrived"
  | "dialog-open"
  | "dialog-close"
  | "expand"
  | "collapse"
  | "notification"
  | "dialog-refused"
  | "error"
  | "theme-on";

/** The values of `--ui-sounds` (`styles/tokens.css`); the first is silence. */
export const UI_SOUND_SCHEMES = ["none", "win95"] as const;
export type UiSoundScheme = (typeof UI_SOUND_SCHEMES)[number];

export const SCHEME_PATCHES: Record<Exclude<UiSoundScheme, "none">, Record<UiSoundEvent, PatchName>> = {
  win95: {
    "button-press": "buttonTick",
    "link-press": "clickDownRelay",
    "rows-arrived": "expandPaper",
    "dialog-open": "expandPaper",
    "dialog-close": "collapsePaper",
    expand: "expandStepUp",
    collapse: "collapseStepDown",
    notification: "dullBonk",
    "dialog-refused": "brightDing",
    error: "lowCluster",
    "theme-on": "shortMorningPad",
  },
};
