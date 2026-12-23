import { describe, expect, it, vi } from "vitest";
import { parsePreferenceStorageChange } from "./displayPreferenceStorageSync";
import { failedWriteSounds } from "./api";
import { arrivalsAreNews } from "./rowArrivalAnimation";
import { checkSound, expanderSound, pressedSound, isButtonPress, isCurrentPageHref, isPlainPress, unreadRose } from "./uiSoundListeners";
import { PATCHES, patchDuration, type UiSoundScheme } from "./uiSoundPatches";
import { ceilingCurve, schedulePatch } from "./uiSoundRender";
import { createRateLimiter, createUiSoundEngine, previewUiSoundEngine, quietly } from "./uiSounds";
import { UI_SOUNDS_LS_KEY } from "./uiSoundsPreference";

/** A context that records what is built: how often one was made, and each source's start time. */
function fakeAudio(initial: AudioContextState = "running") {
  const log = { made: 0, suspended: 0, played: [] as unknown[], stopped: 0, started: [] as number[], busGains: [] as number[] };
  const param = () => ({ value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
  const node = () => ({ connect: vi.fn(), playbackRate: param(), detune: param(), delayTime: param(), gain: param(), frequency: param(), Q: param(), start: (t: number) => log.started.push(t), stop: vi.fn() });
  const silent = () => ({ ...node(), start: () => 0 });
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
    suspend() {
      log.suspended += 1;
      return Promise.resolve();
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
    createWaveShaper = () => ({ ...node(), curve: null });
    createDelay = node;
    /** A played buffer is started with no time; a burst built live has one. */
    createBufferSource() {
      const source = { ...node(), buffer: null as unknown, onended: null, disconnect: vi.fn(), stop: () => void (log.stopped += 1) };
      source.start = (t: number | undefined) => {
        if (t === undefined) return log.played.push(source.buffer);
        return log.started.push(t);
      };
      return source;
    }
    createBuffer(_channels: number, length: number) {
      return { getChannelData: () => new Float32Array(length) };
    }
  }
  class FakeOffline extends FakeContext {
    length: number;
    constructor(_channels: number, length: number) {
      super();
      log.made -= 1;
      this.length = length;
    }
    // Drawing is not playing: nothing of it is logged.
    override createOscillator = silent;
    override createBufferSource() {
      return { ...silent(), buffer: null as unknown, onended: null, disconnect: vi.fn(), stop: vi.fn() };
    }
    startRendering() {
      const samples = new Float32Array(this.length);
      return Promise.resolve({ drawn: this.length, getChannelData: () => samples });
    }
  }
  return { log, FakeContext, FakeOffline };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

type Over = { scheme?: UiSoundScheme; enabled?: boolean; hidden?: boolean; framed?: boolean; activating?: boolean; state?: AudioContextState };
function engine(over: Over = {}) {
  const audio = fakeAudio(over.state);
  vi.stubGlobal("AudioContext", audio.FakeContext);
  vi.stubGlobal("OfflineAudioContext", audio.FakeOffline);
  let now = 0;
  const host = {
    scheme: () => over.scheme ?? "win95",
    enabled: () => over.enabled ?? true,
    hidden: () => over.hidden ?? false,
    framed: () => over.framed ?? false,
    activating: () => over.activating ?? true,
    now: () => now,
  };
  return { ...createUiSoundEngine(host), log: audio.log, wait: (ms: number) => (now += ms) };
}

describe("the limits", () => {
  it("never drops a sound the user's input asked for, however fast", () => {
    const allow = createRateLimiter();
    for (let i = 0; i < 20; i++) expect(allow("link-press", i * 30), `press ${i}`).toBe(true);
    // Queued behind a busy page: handled at once.
    expect([allow("link-press", 570), allow("link-press", 570), allow("expand", 570)]).toEqual([true, true, true]);
  });

  it("limits what nobody asked for: four a second, one never twice within 80 ms", () => {
    const allow = createRateLimiter();
    expect(allow("notification", 0)).toBe(true);
    expect(allow("notification", 79)).toBe(false);
    expect([allow("notification", 80), allow("rows-arrived", 100), allow("notification", 200), allow("rows-arrived", 300)]).toEqual([true, true, true, false]);
    expect(allow("rows-arrived", 1000)).toBe(true);
  });

  it("makes a burst of failed writes one chord", () => {
    const allow = createRateLimiter();
    expect([allow("error", 0), allow("error", 100), allow("error", 499), allow("error", 500)]).toEqual([true, false, false, true]);
  });

  it("holds the output under −3 dBFS and leaves quieter sound as it is", () => {
    const curve = ceilingCurve(2001);
    expect(Math.max(...curve)).toBeLessThanOrEqual(0.708);
    expect(Math.min(...curve)).toBeGreaterThanOrEqual(-0.708);
    expect(curve[1000 + 400]).toBeCloseTo(0.4, 5);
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

  it("plays a drawn patch with a bare start once it is drawn, and restarts a long one", async () => {
    const e = engine();
    e.prepare();
    await settle();
    expect(e.log.made).toBe(0);
    e.log.started.length = 0;
    e.play("dialog-open", { gesture: true });
    await settle();
    expect(e.log.played).toHaveLength(1);
    expect(e.log.started).toEqual([]);
    e.play("dialog-refused");
    e.wait(100);
    e.play("dialog-refused");
    expect(e.log).toMatchObject({ stopped: 1 });
    expect(e.log.played).toHaveLength(3);
  });

  it("counts what input asked for, not what arrived by itself", () => {
    const e = engine();
    e.unlock();
    e.play("notification");
    e.play("button-press");
    expect(e.claims()).toBe(0);
    e.play("dialog-close");
    expect(e.claims()).toBe(1);
  });

  it("starts a gesture's sound once a sleeping context has woken, and drops any other", async () => {
    const e = engine({ state: "suspended" });
    expect(e.play("theme-on", { gesture: true })).toBe(true);
    await settle();
    expect(e.log.started.length + e.log.played.length).toBeGreaterThan(0);
  });

  it("drops a press's sound that woke too late, and waits longer for the greeting", async () => {
    const e = engine({ state: "suspended" });
    e.play("link-press", { gesture: true });
    e.wait(1000);
    await settle();
    expect([...e.log.started, ...e.log.played]).toEqual([]);
    const greeting = engine({ state: "suspended" });
    greeting.play("theme-on", { gesture: true });
    greeting.wait(1000);
    await settle();
    expect(greeting.log.started.length + greeting.log.played.length).toBeGreaterThan(0);
  });

  it("plays the patch the event names", async () => {
    const e = engine();
    e.play("link-press", { gesture: true });
    await settle();
    const frames = Math.ceil((patchDuration(PATCHES.link) + 0.02) * 48000);
    expect(e.log.played).toMatchObject([{ drawn: frames }]);
  });
});

describe("the About preview's frame, on the page's engine", () => {
  it("is heard answering its input, and never for what nobody asked or for the theme's greeting", async () => {
    const page = engine();
    const preview = previewUiSoundEngine(page);
    expect(preview.play("link-press", { gesture: true })).toBe(true);
    for (const event of ["rows-arrived", "notification", "error", "theme-on"] as const) {
      expect(preview.play(event, { gesture: true }), event).toBe(false);
    }
    await settle();
    expect(page.log.played).toHaveLength(1);
    expect(page.log.made).toBe(1);
  });
});

describe("when an event activates nothing, and when nothing may sound", () => {
  it("makes no context for such an event", () => {
    const e = engine({ activating: false });
    e.unlock();
    expect(e.play("error", { gesture: true })).toBe(false);
    expect(e.log.made).toBe(0);
  });

  it("lets the context go only then", () => {
    let scheme: UiSoundScheme = "win95";
    const audio = fakeAudio();
    vi.stubGlobal("AudioContext", audio.FakeContext);
    vi.stubGlobal("OfflineAudioContext", audio.FakeOffline);
    const e = createUiSoundEngine({ scheme: () => scheme, enabled: () => true, hidden: () => false, framed: () => false, activating: () => true, now: () => 0 });
    e.unlock();
    e.rest();
    expect(audio.log.suspended).toBe(0);
    scheme = "none";
    e.rest();
    expect(audio.log.suspended).toBe(1);
  });

  it("never throws into its caller", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      quietly(() => {
        throw new Error("boom");
      }, false)
    ).toBe(false);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });
});

describe("a patch's schedule", () => {
  it("starts one source per note (two with FM) and per burst, at its offset", () => {
    const { log, FakeContext } = fakeAudio();
    const ctx = new FakeContext() as unknown as BaseAudioContext;
    schedulePatch(ctx, ctx.destination, PATCHES.expand, 2);
    expect(log.started).toEqual([2, 2, 2, 2]);
  });

  it("keeps what is heard often within 0.25 s, and every sound within 2 s", () => {
    const often = new Set(["button", "link", "expand", "collapse", "toggleOn", "toggleOff", "rows", "dragStart", "drop"]);
    for (const [name, patch] of Object.entries(PATCHES)) expect(patchDuration(patch), name).toBeLessThanOrEqual(often.has(name) ? 0.25 : 2);
  });

  it("holds a short note's decay: the hold is never before the decay's end", () => {
    const { FakeContext } = fakeAudio();
    const ctx = new FakeContext() as unknown as BaseAudioContext;
    const ramps: number[] = [];
    const holds: number[] = [];
    const gain = ctx.createGain.bind(ctx);
    ctx.createGain = () => {
      const node = gain();
      node.gain.exponentialRampToValueAtTime = (_v: number, t: number) => (ramps.push(t), node.gain);
      node.gain.setValueAtTime = (_v: number, t: number) => (holds.push(t), node.gain);
      return node;
    };
    // 0.0021 + 0.011 − 0.0015 rounds below 0.0021 + 0.0015 + 0.0095.
    schedulePatch(ctx, ctx.destination, { gain: 1, voices: [{ wave: "sine", env: [0.0015, 0.2, 0.001, 0.01], notes: [[69, 0.0021, 0.011]] }] }, 0);
    expect(holds[2]).toBeGreaterThanOrEqual(ramps[0] as number);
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

  it("an expander is a control with a disclosure caret or marked as one, and says which way it goes", () => {
    const el = (attrs: Record<string, string>, { caret = false, disabled = false } = {}) => ({
      getAttribute: (n: string) => attrs[n] ?? null,
      matches: (selectors: string) => (disabled && selectors === ":disabled") || (selectors === "[data-disclosure]" && "data-disclosure" in attrs),
      querySelector: () => (caret ? {} : null),
    });
    expect(expanderSound(el({ "aria-expanded": "false" }, { caret: true }))).toBe("expand");
    expect(expanderSound(el({ "aria-expanded": "true", "data-disclosure": "" }))).toBe("collapse");
    expect(expanderSound(el({ "aria-expanded": "false", "data-ui-sound": "expander" }))).toBe("expand");
    // A form's button, a popup's trigger.
    expect(expanderSound(el({ "aria-expanded": "false" }))).toBeNull();
    expect(expanderSound(el({ "aria-expanded": "false", "data-ui-sound": "none" }, { caret: true }))).toBeNull();
    expect(expanderSound(el({ "aria-expanded": "false" }, { caret: true, disabled: true }))).toBeNull();
    expect(expanderSound(el({}, { caret: true }))).toBeNull();
  });

  it("a link is heard on a plain primary press only", () => {
    const press = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
    expect(isPlainPress(press)).toBe(true);
    for (const held of [{ button: 2 }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
      expect(isPlainPress({ ...press, ...held })).toBe(false);
    }
  });

  it("a checkbox or a switch says what it becomes; a radio and a disabled one say nothing", () => {
    const el = (kind: string, extra: { checked?: boolean; aria?: string } = {}) => ({
      checked: extra.checked,
      getAttribute: () => extra.aria ?? null,
      matches: (selectors: string) => selectors.split(", ").includes(kind),
    });
    expect(checkSound(el("input[type=checkbox]", { checked: true }))).toBe("toggle-on");
    expect(checkSound(el("input[type=checkbox]", { checked: false }))).toBe("toggle-off");
    expect(checkSound(el("[role=switch]", { aria: "false" }))).toBe("toggle-on");
    expect(checkSound(el("[role=switch]", { aria: "true" }))).toBe("toggle-off");
    expect(checkSound(el("input[type=radio]", { checked: true }))).toBeNull();
    expect(checkSound(el(":disabled", { checked: true }))).toBeNull();
  });

  it("tells a pressed toggle from a segmented choice by what changed", () => {
    const alone = { changed: false, exists: false };
    expect(pressedSound(false, true, alone)).toBe("toggle-on");
    expect(pressedSound(true, false, alone)).toBe("toggle-off");
    // Another of the row let go, or the chosen one pressed again.
    expect(pressedSound(false, true, { changed: true, exists: true })).toBe("button-press");
    expect(pressedSound(true, true, { changed: false, exists: true })).toBe("button-press");
    // One of several that stand on their own.
    expect(pressedSound(false, true, { changed: false, exists: true })).toBe("toggle-on");
  });

  it("a write speaks once per press, not over what the press already said, and closes nothing", async () => {
    const e = engine();
    e.unlock();
    await settle();
    e.input();
    const press = e.writing();
    expect(e.answered()).toBe(true);
    e.written(press, "success");
    e.written(press, "delete");
    expect(e.log.played).toHaveLength(1);
    e.input();
    expect(e.answered()).toBe(false);
    e.play("toggle-on");
    expect(e.answered()).toBe(true);
    expect(e.wrote()).toBe(false);
    e.written(e.writing(), "success");
    expect(e.log.played).toHaveLength(2);
  });

  it("a button is a button, a disabled one and a link are not", () => {
    const el = (kind: string) => ({
      matches: (selectors: string) => (selectors.includes(":disabled") ? kind === "disabled" : selectors.split(", ").includes(kind === "disabled" ? "button" : kind)),
    });
    for (const kind of ["button", "[role=tab]", "input[type=checkbox]", "[role=button]", "select"]) expect(isButtonPress(el(kind)), kind).toBe(true);
    expect(isButtonPress(el("disabled"))).toBe(false);
    expect(isButtonPress(el("a[href]"))).toBe(false);
  });

  it("only a failed request that asked to change something is heard", () => {
    expect(failedWriteSounds({})).toBe(false);
    expect(failedWriteSounds({ method: "get" })).toBe(false);
    expect(failedWriteSounds({ method: "POST" })).toBe(true);
    expect(failedWriteSounds({ method: "DELETE" })).toBe(true);
    expect(failedWriteSounds({ method: "POST", computeOnly: true })).toBe(false);
  });

  it("new rows are news only against a list fetched since this one was mounted", () => {
    expect(arrivalsAreNews(1000, 2000)).toBe(false);
    expect(arrivalsAreNews(2000, 2000)).toBe(true);
    expect(arrivalsAreNews(3000, 2000)).toBe(true);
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
