import { describe, expect, it, vi } from "vitest";
import { hoverUnlessSelect } from "../scripts/postcss-pointer-feedback.mjs";
import { activateProps, readPointerFeedback, revealProps } from "./pointerFeedback";

const key = (k: string) => ({ key: k, preventDefault: vi.fn() }) as never;

describe("pointer feedback", () => {
  it("is hover unless the theme says select, and refuses anything else", () => {
    expect(readPointerFeedback(() => "")).toBe("hover");
    expect(readPointerFeedback(() => "select")).toBe("select");
    expect(() => readPointerFeedback(() => "none")).toThrow();
  });

  it("reveals by the hover props, or by a press that toggles", () => {
    const hover = { onPointerEnter: vi.fn() };
    const toggle = vi.fn();
    expect(revealProps("hover", hover, toggle)).toBe(hover);
    expect(revealProps("select", hover, toggle)).toEqual({ onClick: toggle });
  });

  it("opens on a press under hover, and on a double press or Enter under select", () => {
    for (const mode of ["hover", "select"] as const) {
      const open = vi.fn();
      const pick = vi.fn();
      const props = activateProps(mode, open, pick);
      props.onClick({} as never);
      expect([open.mock.calls.length, pick.mock.calls.length]).toEqual(mode === "hover" ? [1, 0] : [0, 1]);
      expect("onDoubleClick" in props).toBe(mode === "select");
      open.mockClear();
      pick.mockClear();
      props.onKeyDown(key("Enter"));
      expect([open.mock.calls.length, pick.mock.calls.length]).toEqual([1, 0]);
      props.onKeyDown(key(" "));
      expect([open.mock.calls.length, pick.mock.calls.length]).toEqual(mode === "hover" ? [2, 0] : [1, 1]);
    }
  });

  it("turns off every :hover under select, adding no specificity", () => {
    const off = ':not(:where([data-pointer-feedback="select"] *))';
    expect(hoverUnlessSelect(".a:hover .b, .c:not(:hover)")).toBe(`.a:hover${off} .b, .c:not(:hover${off})`);
    expect(hoverUnlessSelect("tr:hover::after")).toBe(`tr:hover${off}::after`);
  });
});
