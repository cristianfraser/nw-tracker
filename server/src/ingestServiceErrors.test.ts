import { afterAll, describe, expect, it } from "vitest";
import { TRIAGE_WORKER_ERROR_SITE } from "nw-tracker-contracts/requests/conditionFindings";
import { conditionTriageTier } from "./conditionTriage/families/index.js";
import { db } from "./db.js";
import { ingestServiceErrorSite, recordIngestServiceError, serviceErrorLike } from "./ingestServiceErrors.js";
import { errorSignature, resetRuntimeErrorMemory, runtimeErrorConditionKey } from "./runtimeErrors.js";

afterAll(() => {
  resetRuntimeErrorMemory();
  db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'error:%'`).run();
  db.prepare(`DELETE FROM runtime_error_signatures WHERE message_norm LIKE 'vitest-source%'`).run();
});

describe("errors reported by an outside process", () => {
  it("the ingest service is the source unless one is named", () => {
    expect(ingestServiceErrorSite("report:give-up")).toBe("ingest-service:report:give-up");
    expect(ingestServiceErrorSite("process:uncaughtException", TRIAGE_WORKER_ERROR_SITE)).toBe("condition-triage-worker:process:uncaughtException");
  });

  it("the triage worker's own crash is recorded and never triaged", () => {
    const reported = { source: TRIAGE_WORKER_ERROR_SITE, site: "process:uncaughtException", error_class: "TypeError", message: "vitest-source crash" } as const;
    recordIngestServiceError(reported);
    const key = runtimeErrorConditionKey(errorSignature(ingestServiceErrorSite(reported.site, reported.source), serviceErrorLike(reported)).hash);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ?`).get(key)).toEqual({ n: 1 });
    expect(conditionTriageTier(key)).toBe("none");
  });
});
