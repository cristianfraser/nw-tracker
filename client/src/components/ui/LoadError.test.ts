import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ApiStatusError, missingDataOfAnswer } from "../../api";
import i18n from "../../i18n";
import { LoadError } from "./LoadError";

const drawn = (error: Error) =>
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, createElement(LoadError, { error, line: "the view's line" })))
  );

describe("LoadError", () => {
  it("says what a new install does not have yet in the muted line, not as a failure", () => {
    const missing = missingDataOfAnswer(409, JSON.stringify({ error: "server text", code: "no_data_yet", reason: "dollar_rate" }));
    expect(drawn(new ApiStatusError("server text", 409, missing))).toBe(`<p class="muted">${i18n.t("common.noDataYet.dollar_rate")}</p>`);
  });

  it("keeps any other refusal a red line", () => {
    expect(drawn(new ApiStatusError("server text", 409))).toMatch(/^<p class="error">/);
  });
});
