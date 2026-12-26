import express from "express";
import { describe, expect, it } from "vitest";
import { NoDataYetError } from "./noDataYet.js";
import { terminalErrorHandler } from "./terminalErrorHandler.js";

describe("a page with nothing to work from yet", () => {
  it("answers 409 no_data_yet with its reason, not a 500", async () => {
    const app = express();
    app.get("/api/x", () => {
      throw new NoDataYetError("ledger");
    });
    app.use(terminalErrorHandler);
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no port");
      const res = await fetch(`http://127.0.0.1:${address.port}/api/x`);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "no_data_yet", reason: "ledger" });
    } finally {
      server.close();
    }
  });
});
