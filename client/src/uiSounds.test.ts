import { describe, expect, it, vi } from "vitest";
import { parsePreferenceStorageChange } from "./displayPreferenceStorageSync";
import { expanderSound, isCurrentPageHref, unreadRose } from "./uiSoundListeners";
import { PATCHES, patchDuration, SCHEME_PATCHES, stretchPatch, type Patch, type UiSoundScheme } from "./uiSoundPatches";
import { createRateLimiter, createUiSoundEngine, schedulePatch } from "./uiSounds";
import { UI_SOUNDS_LS_KEY } from "./uiSoundsPreference";

/** A context that records what is built: how often one was made, and each source's start time. */
function fakeAudio(initial: AudioContextState = "running") {
  const log = { made: 0, started: [] as number[], busGains: [] as number[] };
  const param = () => ({ value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
  const node = () => ({ connect: vi.fn(), gain: param(), frequency: param(), Q: param(), start: (t: number) => log.started.push(t), stop: vi.fn() });
  class FakeContext {
    state = initial;
    currentTime = 10;
    sampleRate = 8000;
    destination = node();
    constructor() {
      log.made += 1;
    }
    /** Like a real one, it is not running until later. */
    resume() {
      return Promise.resolve().then(() => {
        this.state = "running";
      });
    }
    createGain() {
      const gain = node();
      let value = 0;
      Object.defineProperty(gain.gain, "value", {
        get: () => value,
        set: (v: number) => {
          value = v;
          log.busGains.push(v);
        },
      });
      return gain;
    }
    createOscillator = node;
    createBiquadFilter = node;
    createBufferSource = node;
    createBuffer(_channels: number, length: number) {
      return { getChannelData: () => new Float32Array(length) };
    }
  }
  return { log, FakeContext };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

type Over = { scheme?: UiSoundScheme; enabled?: boolean; hidden?: boolean; framed?: boolean; state?: AudioContextState };
function engine(over: Over = {}) {
  const audio = fakeAudio(over.state);
  vi.stubGlobal("AudioContext", audio.FakeContext);
  let now = 0;
  const host = {
    scheme: () => over.scheme ?? "win95",
    enabled: () => over.enabled ?? true,
    hidden: () => over.hidden ?? false,
    framed: () => over.framed ?? false,
    now: () => now,
  };
  return { ...createUiSoundEngine(host), log: audio.log, wait: (ms: number) => (now += ms) };
}

describe("the rate limit", () => {
  it("allows four sounds a second and never one sound twice within 80 ms", () => {
    const allow = createRateLimiter();
    expect(allow("a", 0)).toBe(true);
    expect(allow("a", 79)).toBe(false);
    expect(allow("a", 80)).toBe(true);
    expect([allow("b", 100), allow("c", 200), allow("d", 300)]).toEqual([true, true, false]);
    expect(allow("d", 1000)).toBe(true);
  });
});

describe("the engine", () => {
  it("makes no context and builds nothing before a gesture", () => {
    const e = engine();
    expect(e.play("error")).toBe(false);
    expect(e.log).toMatchObject({ made: 0, started: [] });
    e.unlock();
    expect(e.log.started).toEqual([]);
    expect(e.play("error")).toBe(true);
    expect(e.log.made).toBe(1);
  });

  it.each([{ scheme: "none" as const }, { enabled: false }, { framed: true }, { hidden: true }])("is silent with %o", (over) => {
    const e = engine(over);
    e.unlock();
    expect(e.play("error", { gesture: true })).toBe(false);
    expect(e.log.started).toEqual([]);
    if (!("hidden" in over)) expect(e.log.made).toBe(0);
  });

  it("starts a gesture's sound once a sleeping context has woken, and drops any other", async () => {
    const e = engine({ state: "suspended" });
    expect(e.play("theme-on", { gesture: true })).toBe(true);
    await settle();
    expect(e.log.started.length).toBeGreaterThan(0);
  });

  it("drops a press's sound that woke too late, and waits longer for the greeting", async () => {
    const e = engine({ state: "suspended" });
    e.play("link-press", { gesture: true });
    e.wait(1000);
    await settle();
    expect(e.log.started).toEqual([]);
    const greeting = engine({ state: "suspended" });
    greeting.play("theme-on", { gesture: true });
    greeting.wait(1000);
    await settle();
    expect(greeting.log.started.length).toBeGreaterThan(0);
  });

  it("builds the patch the event names, at the context's clock", () => {
    const e = engine();
    e.play("link-press", { gesture: true });
    expect(e.log.busGains).toContain(PATCHES.clickDownRelay.gain);
    expect(e.log.started).toEqual([10.005, 10.012]);
  });
});

describe("a patch's schedule", () => {
  it("starts one source per note (two with FM) and per burst, at its offset", () => {
    const { log, FakeContext } = fakeAudio();
    const ctx = new FakeContext() as unknown as BaseAudioContext;
    schedulePatch(ctx, ctx.destination, PATCHES.lowCluster, 2);
    expect(log.started).toEqual([2, 2, 2, 2, 2, 2, 2]);
    log.started.length = 0;
    schedulePatch(ctx, ctx.destination, PATCHES.expandStepUp, 0);
    expect(log.started).toEqual([0, 0.035]);
  });

  it("keeps the startup chime within 1.5 s and every other sound within 1 s", () => {
    for (const [name, patch] of Object.entries(PATCHES)) {
      expect(patchDuration(patch), name).toBeLessThanOrEqual(name === SCHEME_PATCHES.win95["theme-on"] ? 1.5 : 1);
    }
  });

  it("starts every patch at once, and a click, tick or paper at full level within 2 ms", () => {
    const short = new Set(["clickDownRelay", "expandStepUp", "collapseStepDown", "expandPaper", "collapsePaper"]);
    for (const [name, patch] of Object.entries(PATCHES as Record<string, Patch>)) {
      const first = [
        ...(patch.voices ?? []).flatMap((v) => v.notes.map(([, at]) => ({ at, attack: v.env[0] }))),
        ...(patch.noise ?? []).map(([at, , , , , , attack]) => ({ at, attack })),
      ].filter((s) => s.at === 0);
      expect(first.length, name).toBeGreaterThan(0);
      if (short.has(name)) for (const s of first) expect(s.attack, name).toBeLessThanOrEqual(0.002);
    }
  });

  it("stretches times and leaves pitches and levels", () => {
    const stretched = stretchPatch(PATCHES.expandStepUp, 2);
    expect(stretched.gain).toBe(PATCHES.expandStepUp.gain);
    expect(stretched.voices?.[0]?.notes).toEqual([[67, 0, 0.06], [74, 0.07, 0.08]]);
  });
});

describe("what the listeners hear", () => {
  const here = "http://app.test/flows/expenses?tab=cc";

  it("a link to the page it is on, or a section of it, is no navigation", () => {
    expect(isCurrentPageHref("/flows/expenses/?tab=cc#top", here)).toBe(true);
    expect(isCurrentPageHref("/flows/expenses", here)).toBe(false);
    expect(isCurrentPageHref("/flows", here)).toBe(false);
    expect(isCurrentPageHref("http://other.test/flows/expenses?tab=cc", here)).toBe(false);
  });

  it("an expander says which way it goes; a popup's trigger and a plain button do not", () => {
    const el = (attrs: Record<string, string>, disabled = false) => ({
      getAttribute: (n: string) => attrs[n] ?? null,
      hasAttribute: (n: string) => n in attrs,
      matches: (selectors: string) => (disabled && selectors.includes(":disabled")) || (attrs.role === "combobox" && selectors.includes("[role=combobox]")),
    });
    expect(expanderSound(el({ "aria-expanded": "false" }))).toBe("expand");
    expect(expanderSound(el({ "aria-expanded": "true" }))).toBe("collapse");
    expect(expanderSound(el({ "aria-expanded": "false", "aria-haspopup": "dialog" }))).toBeNull();
    expect(expanderSound(el({ "aria-expanded": "false" }, true))).toBeNull();
    expect(expanderSound(el({ "aria-expanded": "false", role: "combobox" }))).toBeNull();
    expect(expanderSound(el({}))).toBeNull();
  });

  it("the unread count rises only past one already seen", () => {
    expect(unreadRose(null, 3)).toBe(false);
    expect(unreadRose(3, 3)).toBe(false);
    expect(unreadRose(3, 2)).toBe(false);
    expect(unreadRose(2, 3)).toBe(true);
  });

  it("another tab's «Sounds» choice is a preference change", () => {
    expect(parsePreferenceStorageChange(UI_SOUNDS_LS_KEY, "off")).toEqual({ pref: "uiSounds", value: "off" });
    expect(parsePreferenceStorageChange(UI_SOUNDS_LS_KEY, "loud")).toBeNull();
  });
});
