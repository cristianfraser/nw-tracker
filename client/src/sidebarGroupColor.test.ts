import { describe, expect, it } from "vitest";
import { sidebarGroupColorRgb } from "./portfolioNavFromApi";
import type { NavTreeNodeDto } from "./types";

const node = (slug: string, color_rgb: string, children: NavTreeNodeDto[] = []) =>
  ({ slug, color_rgb, children }) as unknown as NavTreeNodeDto;

describe("sidebarGroupColorRgb", () => {
  const nav = {
    main: [node("inversiones", "1,1,1", [node("brokerage", "2,2,2")])],
    net_worth: node("net_worth", "3,3,3"),
  };

  it("finds a group under main and the net-worth group beside it", () => {
    expect(sidebarGroupColorRgb(nav, "brokerage")).toBe("2,2,2");
    expect(sidebarGroupColorRgb(nav, "net_worth")).toBe("3,3,3");
  });

  it("has none for a slug the tree does not hold, and none before the tree loads", () => {
    expect(sidebarGroupColorRgb(nav, "retirement")).toBeUndefined();
    expect(sidebarGroupColorRgb(undefined, "net_worth")).toBeUndefined();
  });
});
