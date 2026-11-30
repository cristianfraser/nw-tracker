import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppMessageDto } from "../../types";
import { MessageList } from "./MessageList";

const labels = { emptyLabel: "None" };

function row(id: number, title: string, body: string, over: Partial<AppMessageDto> = {}): AppMessageDto {
  return {
    id,
    kind: "log",
    created_at: "2031-02-03 04:05:06",
    read_at: null,
    title,
    body,
    condition_key: null,
    resolved_at: null,
    job_id: null,
    ...over,
  };
}

describe("MessageList", () => {
  it("shows each message as one closed line: title and the detail's first line only", () => {
    const html = renderToStaticMarkup(
      createElement(MessageList, {
        ...labels,
        rows: [row(1, "Synthetic run", "2 steps, all ok.\nok    step one\nok    step two")],
      })
    );
    expect(html).toContain(">Synthetic run</span>");
    expect(html).toContain(">2 steps, all ok.</span>");
    expect(html).not.toContain("step one");
    expect(html).toContain('aria-expanded="false"');
  });

  it("shows five messages and a show-more control when there are more, all of them with showAll", () => {
    const rows = Array.from({ length: 7 }, (_, i) => row(i + 1, `Synthetic ${i + 1}`, "ok"));
    const html = renderToStaticMarkup(createElement(MessageList, { ...labels, rows }));
    expect(html).toContain("Synthetic 5");
    expect(html).not.toContain("Synthetic 6");
    const all = renderToStaticMarkup(createElement(MessageList, { ...labels, rows, showAll: true }));
    expect(all).toContain("Synthetic 7");
  });

  it("words a notification's state: open, resolved, or a one-shot notice; a log has none", () => {
    const html = renderToStaticMarkup(
      createElement(MessageList, {
        ...labels,
        rows: [
          row(1, "Open one", "x", { kind: "notification", condition_key: "c:1" }),
          row(2, "Resolved one", "x", { kind: "notification", condition_key: "c:2", resolved_at: "2031-02-04 00:00:00" }),
          row(3, "Finding", "x", { kind: "notification" }),
          row(4, "Log line", "x"),
        ],
      })
    );
    // Vitest renders Spanish (languagePreference.ts).
    expect(html).toMatch(/Open one.*>Abierta<.*Resolved one.*>Resuelta<.*Finding.*>Aviso<.*Log line/s);
    expect(html.match(/statusWord/g)?.length).toBe(3);
  });

  it("shows the empty label when there are no rows", () => {
    const html = renderToStaticMarkup(createElement(MessageList, { ...labels, rows: [] }));
    expect(html).toContain("None");
  });
});
