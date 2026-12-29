import { expect, it } from "vitest";
import { unbookedDocumentProblems } from "./unbookedDocuments.js";

it("is one problem per kind of notice with its count, and none when everything was booked", () => {
  expect(unbookedDocumentProblems({ "payslip-unread:layout": 3, "racional-unread:racional": 1 })).toEqual([
    "3 document(s) or row(s) not booked: payslip-unread:layout",
    "1 document(s) or row(s) not booked: racional-unread:racional",
  ]);
  expect(unbookedDocumentProblems({})).toEqual([]);
  expect(() => unbookedDocumentProblems({ "payslip-unread:Invented Name": 1 })).toThrow();
});
