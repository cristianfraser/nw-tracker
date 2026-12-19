import { describe, expect, it } from "vitest";
import type { WantedMail } from "./mailFetcher.js";
import { LIDER_STATEMENT_INBOX_PREFIX, LIDER_STATEMENT_SOURCE } from "./liderStatements.js";

const mail = (filenames: string[]): WantedMail => ({
  uid: 1,
  messageId: "<m1@example.test>",
  subject: "Estado de Cuenta Tarjeta Lider Bci Visa",
  date: new Date("2031-01-28T12:00:00Z"),
  kind: "email-cc-statement",
  mailKey: "2031-01-28-m1",
  pdfs: filenames.map((filename, i) => ({ part: String(i + 2), filename })),
  csvs: [],
  bodyPart: null,
});

describe("the Lider statement's inbox name", () => {
  it("says it is a Lider statement, keeps the mail date and is keyed by the mail", () => {
    const [doc] = LIDER_STATEMENT_SOURCE.documents(mail(["155000000.pdf", "Inserto Seguros.pdf"]));
    expect(doc).toMatchObject({ key: "2031-01-28-m1", file: `${LIDER_STATEMENT_INBOX_PREFIX}2031-01-28 155000000.pdf` });
  });
});
