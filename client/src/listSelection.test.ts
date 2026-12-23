import { describe, expect, it, vi } from "vitest";
import { followPointerFeedback, rowKeyAction, type RowKey } from "./listSelection";

const key = (k: string, more: Partial<RowKey> = {}): RowKey => ({ key: k, modified: false, onRow: true, inTextEntry: false, ...more });

describe("list keys", () => {
  it("moves the focus, never the selection, with the arrows and Home/End", () => {
    expect(rowKeyAction(key("ArrowDown"), 1, 3)).toEqual({ type: "focus", index: 2 });
    expect(rowKeyAction(key("ArrowUp"), 1, 3)).toEqual({ type: "focus", index: 0 });
    expect(rowKeyAction(key("Home"), 2, 3)).toEqual({ type: "focus", index: 0 });
    expect(rowKeyAction(key("End"), 0, 3)).toEqual({ type: "focus", index: 2 });
  });

  it("swallows an arrow at an end without wrapping", () => {
    expect(rowKeyAction(key("ArrowUp"), 0, 3)).toEqual({ type: "focus", index: null });
    expect(rowKeyAction(key("ArrowDown"), 2, 3)).toEqual({ type: "focus", index: null });
  });

  it("leaves Tab, modified keys and fields to the browser", () => {
    expect(rowKeyAction(key("Tab"), 0, 3)).toEqual({ type: "none" });
    expect(rowKeyAction(key("Tab", { modified: true }), 0, 3)).toEqual({ type: "none" });
    expect(rowKeyAction(key("ArrowUp", { modified: true }), 1, 3)).toEqual({ type: "none" });
    expect(rowKeyAction(key("ArrowUp", { inTextEntry: true }), 1, 3)).toEqual({ type: "none" });
  });

  it("runs a row on Enter or Space only with focus on the row, and clears on Escape", () => {
    expect(rowKeyAction(key("Enter"), 0, 1)).toEqual({ type: "activate" });
    expect(rowKeyAction(key(" "), 0, 1)).toEqual({ type: "activate" });
    expect(rowKeyAction(key("Enter", { onRow: false }), 0, 1)).toEqual({ type: "none" });
    expect(rowKeyAction(key("Escape"), 0, 1)).toEqual({ type: "clear" });
  });
});

describe("installing", () => {
  const fakeDoc = () => ({ addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelectorAll: vi.fn(() => []) });

  it("touches nothing under hover, and listens only while the mode is select", () => {
    const doc = fakeDoc();
    let mode: "hover" | "select" = "hover";
    let changed = () => {};
    followPointerFeedback({ get: () => mode, subscribe: (l) => ((changed = l), () => {}) }, doc as unknown as Document);
    expect(doc.addEventListener).not.toHaveBeenCalled();
    mode = "select";
    changed();
    changed();
    expect(doc.addEventListener).toHaveBeenCalledTimes(3);
    mode = "hover";
    changed();
    expect(doc.removeEventListener).toHaveBeenCalledTimes(3);
  });
});
