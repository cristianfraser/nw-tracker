/** Patches to sound: each is drawn once into a buffer, and everything plays under one ceiling. */
import { patchDuration, type Patch } from "./uiSoundPatches";

/** Nothing passes `KNEE + CEILING_SPAN` (−3.1 dBFS) at the output, however many sounds overlap. */
const KNEE = 0.5;
const CEILING_SPAN = 0.2;
/** The rate the patches are drawn at; a context running at another resamples. */
const RENDER_RATE = 48000;
/** Silence of an exponential ramp, which cannot reach zero. */
const FLOOR = 0.0001;
/** Web Audio renders this many samples at a time. */
const RENDER_BLOCK = 128;

/** The soft ceiling over the master: straight up to `KNEE`, then bending towards `KNEE + CEILING_SPAN`. */
export function ceilingCurve(points = 2049): Float32Array<ArrayBuffer> {
  return Float32Array.from({ length: points }, (_, i) => {
    const x = (2 * i) / (points - 1) - 1;
    const over = Math.abs(x) - KNEE;
    return over <= 0 ? x : Math.sign(x) * (KNEE + CEILING_SPAN * Math.tanh(over / CEILING_SPAN));
  });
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
  if (p.room) {
    const [time, feedback, wet, hz] = p.room;
    const delay = ctx.createDelay(0.2);
    const damp = ctx.createBiquadFilter();
    damp.type = "lowpass";
    damp.frequency.value = hz;
    damp.Q.value = -3;
    const back = ctx.createGain();
    back.gain.value = feedback;
    const send = ctx.createGain();
    send.gain.value = wet;
    delay.delayTime.value = time;
    out.connect(delay);
    delay.connect(damp);
    damp.connect(back);
    back.connect(delay);
    damp.connect(send);
    send.connect(dest);
  }
  for (const v of p.voices ?? []) {
    const [attack, decay, sustain, release] = v.env;
    for (const [note, at, length] of v.notes) {
      // Chromium shifts the modulator's phase when an FM note starts inside a render block (up to 3 dB
      // louder or quieter than in Firefox): FM notes start on the block grid, at most 1.3 ms away.
      const start = t0 + (v.fm ? (Math.round((at * ctx.sampleRate) / RENDER_BLOCK) * RENDER_BLOCK) / ctx.sampleRate : at);
      const hz = midiHz(note);
      const peak = v.level ?? 1;
      const fall = Math.min(decay, Math.max(length - attack, 0.001));
      const held = Math.max(peak * Math.pow(Math.max(sustain, FLOOR), fall / decay), FLOOR);
      const amp = ctx.createGain();
      amp.gain.setValueAtTime(0, 0);
      amp.gain.setValueAtTime(FLOOR, start);
      amp.gain.linearRampToValueAtTime(peak, start + Math.min(attack, length));
      amp.gain.exponentialRampToValueAtTime(held, start + Math.min(attack, length) + fall);
      // Never a rounding error before the decay's end: Chromium would drop the whole decay.
      amp.gain.setValueAtTime(held, Math.max(start + length, start + Math.min(attack, length) + fall));
      const off = start + Math.max(length, attack + fall) + release;
      amp.gain.exponentialRampToValueAtTime(FLOOR, off);
      amp.gain.linearRampToValueAtTime(0, off + 0.005);
      amp.connect(bus);
      const glide = (oscillator: OscillatorNode) => {
        if (!v.glide) return;
        const [from, seconds] = v.glide;
        oscillator.detune.setValueAtTime((from - note) * 100, start);
        oscillator.detune.linearRampToValueAtTime(0, start + seconds);
      };
      const carrier = ctx.createOscillator();
      carrier.type = v.wave;
      carrier.frequency.value = hz;
      glide(carrier);
      carrier.connect(amp);
      if (v.fm) {
        // The modulator's depth decays, so the attack is the bright part.
        const [ratio, index, depthDecay] = v.fm;
        const modulator = ctx.createOscillator();
        const depth = ctx.createGain();
        modulator.frequency.value = hz * ratio;
        glide(modulator);
        depth.gain.setValueAtTime(index * hz * ratio, start);
        depth.gain.exponentialRampToValueAtTime(index * hz * ratio * 0.15, depthDecay ? Math.min(start + depthDecay, off) : off);
        modulator.connect(depth);
        depth.connect(carrier.frequency);
        modulator.start(start);
        modulator.stop(off + 0.01);
      }
      carrier.start(start);
      carrier.stop(off + 0.01);
    }
  }
  (p.noise ?? []).forEach(([at, length, type, hz, q, level, attack, toHz], i) => {
    const start = t0 + at;
    const source = ctx.createBufferSource();
    source.buffer = noiseBuffer(ctx, length, noiseSeed(i));
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = hz;
    if (toHz) {
      filter.frequency.setValueAtTime(hz, start);
      filter.frequency.exponentialRampToValueAtTime(toHz, start + length);
    }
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

/** A filter or a room cut by the buffer's end would click. */
const END_FADE = 0.006;

/** The patch as a buffer; no gesture needed. */
export async function drawPatch(patch: Patch): Promise<AudioBuffer> {
  const offline = new OfflineAudioContext(1, Math.ceil((patchDuration(patch) + 0.02) * RENDER_RATE), RENDER_RATE);
  schedulePatch(offline, offline.destination, patch, 0);
  const buffer = await offline.startRendering();
  const samples = buffer.getChannelData(0);
  samples.subarray(-Math.round(END_FADE * RENDER_RATE)).forEach((x, i, tail) => (tail[i] = x * (1 - (i + 1) / tail.length)));
  return buffer;
}
