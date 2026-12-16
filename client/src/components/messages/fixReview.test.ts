import { describe, expect, it } from "vitest";
import type { ConditionFixReviewDto } from "nw-tracker-contracts/dto/conditionFindings";
import { canTakeFix, groupCaptures, orderedMoves, reviewFileUrl } from "./fixReview";

function review(over: Partial<ConditionFixReviewDto> = {}): ConditionFixReviewDto {
  return {
    finding_id: 3,
    condition_key: "broker-balance:1:usd",
    option_id: "a",
    kind: "code",
    status: "ready",
    branch: null,
    explanation: null,
    predicted: [],
    measured: [],
    predicted_not_moved: [],
    judge: { before_diff: 1, after_diff: 0, within_tolerance: true },
    captures: [],
    diff_text: null,
    error: null,
    acknowledged_at: null,
    take_commands: ["git fetch"],
    ...over,
  };
}
const move = (path: string, predicted: boolean) => ({ endpoint: "/e", path, before: 1, after: 2, predicted });

describe("canTakeFix", () => {
  it("needs commands, a judge within tolerance and, with an unpredicted change, an acknowledgement", () => {
    expect(canTakeFix(review())).toBe(true);
    expect(canTakeFix(review({ take_commands: null }))).toBe(false);
    expect(canTakeFix(review({ judge: { before_diff: 1, after_diff: 1, within_tolerance: false } }))).toBe(false);
    expect(canTakeFix(review({ measured: [move("a", false)] }))).toBe(false);
    expect(canTakeFix(review({ measured: [move("a", false)], acknowledged_at: "2031-01-01 00:00:00" }))).toBe(true);
    expect(canTakeFix(review({ measured: [move("a", true)] }))).toBe(true);
    expect(canTakeFix(review({ kind: "data" }))).toBe(false);
    expect(canTakeFix(review({ status: "building" }))).toBe(false);
  });
});

describe("orderedMoves", () => {
  it("lists the unpredicted fields first", () => {
    expect(orderedMoves(review({ measured: [move("p", true), move("u", false)] })).map((m) => m.path)).toEqual(["u", "p"]);
  });
});

describe("groupCaptures", () => {
  it("groups a page's images and lists the unchanged pages by name only", () => {
    const g = groupCaptures([
      { name: "a-before.png", page: "/x", kind: "before", unchanged: false },
      { name: "a-after.png", page: "/x", kind: "after", unchanged: false },
      { name: "a-diff.png", page: "/x", kind: "diff", unchanged: false },
      { name: "b-before.png", page: "/y", kind: "before", unchanged: true },
      { name: "b-after.png", page: "/y", kind: "after", unchanged: true },
    ]);
    expect(g.changed).toEqual([{ page: "/x", before: "a-before.png", after: "a-after.png", diff: "a-diff.png", gifBefore: null, gifAfter: null }]);
    expect(g.unchanged).toEqual(["/y"]);
    expect(reviewFileUrl(3, "a b.png")).toBe("/api/conditions/findings/3/review/files/a%20b.png");
  });
});
