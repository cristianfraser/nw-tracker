import { describe, expect, it } from "vitest";
import { highlightReducer, highlightedKeyOf, NO_HIGHLIGHT, type HighlightAction } from "./suspendableHighlight";

/** The highlighted key after each action. */
function run(...actions: HighlightAction[]): (string | null)[] {
  let state = NO_HIGHLIGHT;
  return actions.map((a) => highlightedKeyOf((state = highlightReducer(state, a))));
}

const enter = (key: string, held = false): HighlightAction => ({ type: "enter", key, held });
const leave = (key: string | null = null): HighlightAction => ({ type: "leave", key });
const hold: HighlightAction = { type: "held", held: true };
/** Also what a window that loses focus sends. */
const release: HighlightAction = { type: "held", held: false };

describe("highlight suspended by a held key", () => {
  it("comes back when the key is released over the same entry", () => {
    expect(run(enter("a"), hold, release)).toEqual(["a", null, "a"]);
  });
  it("stays gone when the pointer left while the key was held", () => {
    expect(run(enter("a"), hold, leave("a"), release)).toEqual(["a", null, null, null]);
  });
  it("shows what was entered with the key held, on release", () => {
    expect(run(hold, enter("a", true), release)).toEqual([null, null, "a"]);
  });
  it("reads the key from the entering event, over a missed keyup", () => {
    expect(run(enter("a"), hold, leave("a"), enter("b"))).toEqual(["a", null, null, "b"]);
  });
  it("leaving one key keeps another one entered since", () => {
    expect(run(enter("a"), enter("b"), leave("a"), leave())).toEqual(["a", "b", "b", null]);
  });
  it("returns the same state when nothing changes", () => {
    const state = highlightReducer(NO_HIGHLIGHT, enter("a"));
    expect(highlightReducer(state, release)).toBe(state);
    expect(highlightReducer(state, leave("b"))).toBe(state);
  });
});

describe("a pinned highlight", () => {
  const pin = (key: string | null, held = false): HighlightAction => ({ type: "pin", key, held });

  it("stays when the pointer leaves, and a second press or null puts it out", () => {
    const pinned = highlightReducer(NO_HIGHLIGHT, pin("a"));
    expect(highlightedKeyOf(highlightReducer(pinned, { type: "leave", key: null }))).toBe("a");
    expect(highlightedKeyOf(highlightReducer(pinned, pin("b")))).toBe("b");
    expect(highlightedKeyOf(highlightReducer(pinned, pin("a")))).toBeNull();
    expect(highlightedKeyOf(highlightReducer(pinned, pin(null)))).toBeNull();
  });

  it("yields to what the pointer is on, and a held key hides both", () => {
    const pinned = highlightReducer(NO_HIGHLIGHT, pin("a"));
    expect(highlightedKeyOf(highlightReducer(pinned, { type: "enter", key: "b", held: false }))).toBe("b");
    expect(highlightedKeyOf(highlightReducer(pinned, { type: "held", held: true }))).toBeNull();
  });
});
