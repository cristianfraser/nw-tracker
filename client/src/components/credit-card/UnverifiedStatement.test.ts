import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "../../i18n";
import type { CardUnverifiedStatementDto } from "../../types";
import { formatWhen } from "../../storedInstant";
import { UnverifiedStatementQuestion } from "./UnverifiedStatement";

const statement: CardUnverifiedStatementDto = {
  statement_id: 1,
  account_id: 2,
  statement: "vitest-scan.pdf",
  card_last4: "0001",
  currency: "usd",
  billing_month: "2037-03",
  kind: "scan_misses_figure",
  can_accept: true,
  reading_incomplete: false,
  reason: "printed 100 vs parsed 90",
  printed_opening: null,
  printed_billed: 100,
  parsed_net: 90,
  parsed_lines: 3,
  basis: "b",
  acceptance: null,
};
const render = (acceptance: CardUnverifiedStatementDto["acceptance"], canWrite = true, over: Partial<CardUnverifiedStatementDto> = {}) =>
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() }, createElement(UnverifiedStatementQuestion, { statements: [{ ...statement, ...over, acceptance }], canWrite }))
  );

describe("UnverifiedStatementQuestion", () => {
  it("shows the check's finding and offers to accept, again when the statement changed since", () => {
    expect(render(null)).toContain("printed 100 vs parsed 90");
    expect(render(null)).toContain(i18n.t("unverifiedStatements.accept"));
    const changed = render({ accepted_at: "2037-05-01 12:00:00", stands: false });
    expect(changed).toContain(i18n.t("unverifiedStatements.changedSince", { when: formatWhen("2037-05-01 12:00:00") }));
    expect(changed).toContain(i18n.t("unverifiedStatements.accept"));
  });

  it("offers only the undo once accepted, and nothing where nothing can be written", () => {
    const accepted = render({ accepted_at: "2037-05-01 12:00:00", stands: true });
    expect(accepted).toContain(i18n.t("unverifiedStatements.undo"));
    expect(accepted).not.toContain(i18n.t("unverifiedStatements.accept"));
    expect(render(null, false)).not.toContain("<button");
  });

  it("offers nothing for a statement the server says cannot be accepted, and says why", () => {
    const refused = render(null, true, { kind: "successor_differs", can_accept: false });
    expect(refused).not.toContain("<button");
    expect(refused).toContain(i18n.t("unverifiedStatements.cannotAccept"));
    expect(render(null)).not.toContain(i18n.t("unverifiedStatements.cannotAccept"));
    const partial = render(null, true, { kind: "no_printed_total", can_accept: false, reading_incomplete: true });
    expect(partial).not.toContain("<button");
    expect(partial).toContain(i18n.t("unverifiedStatements.readingIncomplete"));
    expect(partial).toContain(i18n.t("unverifiedStatements.closeAnyway"));
  });
});
