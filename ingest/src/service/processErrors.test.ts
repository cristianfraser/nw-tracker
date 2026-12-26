import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ingestServiceErrorSchema, type IngestServiceError } from "nw-tracker-contracts/requests/ingestErrors";
import { installProcessErrorHandlers, sendServiceError, serviceErrorClassOf, serviceErrorReport } from "./processErrors.js";

describe("the service's process errors", () => {
  it("names the class as the server's signature reads it, and builds a body the route accepts", () => {
    class SqliteError extends Error {
      code = "SQLITE_BUSY";
    }
    expect(serviceErrorClassOf(new TypeError("x"))).toBe("TypeError");
    expect(serviceErrorClassOf(new SqliteError("busy"))).toBe("SqliteError[SQLITE_BUSY]");
    expect(serviceErrorClassOf("a string")).toBe("NonError");
    for (const err of [new TypeError("boom"), new SqliteError("busy"), "thrown text", { odd: true }]) {
      expect(ingestServiceErrorSchema.safeParse(serviceErrorReport("process:unhandledRejection", err)).success).toBe(true);
    }
  });

  it("sends no address with the person's data, in the message or the stack", () => {
    const report = serviceErrorReport("process:uncaughtException", new Error("Timeout at https://bank.example.test/v2/11111111-1?rut=11111111-1"));
    expect(report.message).toBe("Timeout at https://bank.example.test/v2/«id»");
    expect(report.stack).not.toContain("11111111-1");
  });

  it("logs, sends and exits 1 on an uncaught exception; a second error while sending is only logged", async () => {
    const proc = new EventEmitter();
    const sent: IngestServiceError[] = [];
    const logs: string[] = [];
    let exited: (code: number) => void = () => undefined;
    const exit = new Promise<number>((resolve) => (exited = resolve));
    installProcessErrorHandlers({ proc: proc as never, send: async (e) => void sent.push(e), log: (m) => logs.push(m), exit: (code) => exited(code) });
    proc.emit("uncaughtException", new RangeError("bad index"));
    proc.emit("unhandledRejection", new Error("later"));
    expect(await exit).toBe(1);
    expect(sent.map((e) => [e.site, e.error_class, e.message])).toEqual([["process:uncaughtException", "RangeError", "bad index"]]);
    expect(logs.filter((l) => l.startsWith("***"))).toHaveLength(2);
  });

  it("exits even when the server never answers", async () => {
    const proc = new EventEmitter();
    const exit = new Promise<number>((resolve) =>
      installProcessErrorHandlers({ proc: proc as never, send: () => new Promise<void>(() => undefined), log: () => undefined, exit: resolve, timeoutMs: 5 })
    );
    proc.emit("unhandledRejection", new Error("never answered"));
    expect(await exit).toBe(1);
  });

  it("a failed send is logged, never thrown", async () => {
    const logs: string[] = [];
    await sendServiceError(async () => { throw new Error("refused"); }, serviceErrorReport("report:give-up", new Error("down")), (m) => logs.push(m));
    expect(logs[0]).toMatch(/not sent to the server: refused/);
  });
});
