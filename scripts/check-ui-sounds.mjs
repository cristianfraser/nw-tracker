#!/usr/bin/env node
/**
 * Every UI sound patch, drawn by real Firefox and Chrome: each must render (a call one browser
 * lacks throws there only) and be audible, and a pile of presses must stay under −3 dBFS.
 *
 *   npm run check:ui-sounds
 *
 * Needs system Chrome and Playwright's Firefox (`npx playwright-core install firefox`).
 */
import { build } from "esbuild";
import { chromium, firefox } from "playwright-core";

const MIN_PEAK = 0.05;
const MIN_RMS = 0.01;
const MAX_STACKED_PEAK = 0.708;

const bundle = await build({
  stdin: {
    contents: `
      import { PATCHES } from "./uiSoundPatches";
      import { ceilingCurve, drawPatch } from "./uiSoundRender";
      window.sounds = { PATCHES, ceilingCurve, drawPatch };
    `,
    resolveDir: new URL("../client/src", import.meta.url).pathname,
    loader: "ts",
  },
  bundle: true,
  format: "iife",
  write: false,
});

async function measure() {
  const { PATCHES, ceilingCurve, drawPatch } = window.sounds;
  const level = (samples) => {
    let peak = 0;
    let sum = 0;
    const window10ms = 480;
    let best = 0;
    for (let i = 0; i < samples.length; i++) {
      peak = Math.max(peak, Math.abs(samples[i]));
      sum += samples[i] ** 2;
      if (i >= window10ms) sum -= samples[i - window10ms] ** 2;
      best = Math.max(best, sum / window10ms);
    }
    return { peak, rms: Math.sqrt(best) };
  };
  const patches = {};
  const buffers = {};
  for (const [name, patch] of Object.entries(PATCHES)) {
    buffers[name] = await drawPatch(patch);
    patches[name] = level(buffers[name].getChannelData(0));
  }
  // Twenty presses 30 ms apart, through the app's master and ceiling.
  const stacked = {};
  for (const name of Object.keys(PATCHES)) {
    const ctx = new OfflineAudioContext(1, 48000 * 2, 48000);
    const master = ctx.createGain();
    master.gain.value = 0.64;
    const ceiling = ctx.createWaveShaper();
    ceiling.curve = ceilingCurve();
    master.connect(ceiling);
    ceiling.connect(ctx.destination);
    for (let i = 0; i < 20; i++) {
      const source = ctx.createBufferSource();
      source.buffer = buffers[name];
      source.connect(master);
      source.start(i * 0.03);
    }
    stacked[name] = level((await ctx.startRendering()).getChannelData(0)).peak;
  }
  return { patches, stacked };
}

let failed = false;
for (const [browserName, launch] of [["firefox", () => firefox.launch()], ["chrome", () => chromium.launch({ channel: "chrome" })]]) {
  const browser = await launch();
  const page = await browser.newPage();
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const { patches, stacked } = await page.evaluate(measure);
  await browser.close();
  for (const [name, { peak, rms }] of Object.entries(patches)) {
    const ok = peak >= MIN_PEAK && rms >= MIN_RMS && stacked[name] <= MAX_STACKED_PEAK;
    failed ||= !ok;
    console.log(`${ok ? "ok  " : "FAIL"} ${browserName.padEnd(8)} ${name.padEnd(18)} peak ${peak.toFixed(3)}  rms10 ${rms.toFixed(3)}  20 stacked ${stacked[name].toFixed(3)}`);
  }
}
process.exit(failed ? 1 : 0);
