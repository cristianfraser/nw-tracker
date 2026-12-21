/**
 * The condition triage's routes (docs/condition-triage-plan.md §3.4). The client's under the demo's
 * read-only rule; the worker's (snapshot, findings, should-yield) under the ingest access rules
 * (local connections, optional bearer token, never the demo).
 */
import type express from "express";
import {
  conditionAnswersSchema,
  conditionDisclosureSchema,
  conditionFindingApplySchema,
  conditionFindingSubmitSchema,
  conditionTriageNowSchema,
  conditionFixReviewAcknowledgeSchema,
  conditionFixReviewBuildSchema,
  conditionFixReviewSubmitSchema,
  conditionTriageSnapshotRequestSchema,
  TRIAGE_OPTION_IDS,
  type TriageOptionId,
  TRIAGE_FIX_PATTERNS,
  triageFixPatternPatchSchema,
  type TriageFixPattern,
} from "nw-tracker-contracts/requests/conditionFindings";
import type { ConditionFindingsResponse } from "nw-tracker-contracts/dto";
import { applyFindingByUser, maybeAutoApply, undoFinding } from "../conditionTriage/apply.js";
import {
  answersOfKey,
  chooseDisclosure,
  dismissFinding,
  findingById,
  findingsOfKey,
  insertAnswers,
  insertFinding,
  openEpisode,
} from "../conditionTriage/findings.js";
import { autoFixesView, setFixPatternMode } from "../conditionTriage/ladder.js";
import { acknowledgeReview, markReviewBuilding, reviewCaptureFile, reviewOf, storeReview } from "../conditionTriage/reviews.js";
import { listShadowRecords, shadowRecordFile } from "../conditionTriage/shadowBundles.js";
import { enqueueConditionTriage, investigateNow, takeTriageSnapshot, triageShouldYield } from "../conditionTriage/triageQueue.js";
import { serverConfig } from "../config.js";
import { pushTriageFinding } from "../pushNotify.js";
import { ingestAuthMiddleware, type IngestAuthConfig } from "../ingestAuth.js";
import { InputError, writeHandler } from "../inputError.js";
import { parseBody } from "./shared.js";

function idParam(req: express.Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new InputError("id must be a positive integer");
  return id;
}

function optionParam(req: express.Request): TriageOptionId {
  const o = String(req.query.option ?? "");
  if (!(TRIAGE_OPTION_IDS as readonly string[]).includes(o)) throw new InputError("option must be a, b or c");
  return o as TriageOptionId;
}

/** Queuing an investigation needs the triage on (`CONDITION_TRIAGE_ENABLED`): with it off no worker claims the job. */
function requireTriageOn(): void {
  if (!serverConfig().conditionTriage) throw new InputError("the condition triage is off on this server", 409, { code: "triage_off" });
}

function requireOpen(key: string): void {
  if (!openEpisode(key)) throw new InputError(`no condition ${key} is open`, 404);
}

export function registerConditionRoutes(app: express.Express, options: { auth?: IngestAuthConfig } = {}): void {
  const worker = ingestAuthMiddleware(options.auth);

  // ── The worker (ingest access rules) ──
  app.post(
    "/api/conditions/triage/snapshot",
    worker,
    writeHandler(async (req, res) => {
      const { job_id } = parseBody(conditionTriageSnapshotRequestSchema, req);
      res.json(await takeTriageSnapshot(job_id, new Date()));
    })
  );
  app.get("/api/conditions/triage/should-yield", worker, (_req, res) => {
    res.json({ yield: triageShouldYield() });
  });
  app.post(
    "/api/conditions/findings",
    worker,
    writeHandler((req, res) => {
      const id = insertFinding(parseBody(conditionFindingSubmitSchema, req));
      const auto = maybeAutoApply(id, new Date());
      const finding = findingById(id);
      // Once per stored finding, after auto-apply decided: «fixed automatically», «fix ready» or «question» (title only).
      void pushTriageFinding(finding);
      res.status(201).json({ id, auto, finding });
    })
  );

  app.put(
    "/api/conditions/findings/:id/review",
    worker,
    writeHandler((req, res) => {
      res.json({ review: storeReview(idParam(req), parseBody(conditionFixReviewSubmitSchema, req)) });
    })
  );

  // ── The client ──
  app.get(
    "/api/conditions/findings/:id/review",
    writeHandler((req, res) => {
      res.json(reviewOf(idParam(req), optionParam(req)));
    })
  );
  app.get(
    "/api/conditions/findings/:id/review/files/:name",
    writeHandler((req, res) => {
      res.sendFile(reviewCaptureFile(idParam(req), String(req.params.name)), { headers: { "cache-control": "private, no-store" } });
    })
  );
  app.post(
    "/api/conditions/findings/:id/review",
    writeHandler((req, res) => {
      const { option } = parseBody(conditionFixReviewBuildSchema, req);
      requireTriageOn();
      const finding = findingById(idParam(req));
      const o = finding.options.find((x) => x.id === option);
      if (!o) throw new InputError(`finding ${finding.id} has no option ${option}`, 404);
      const kind = finding.verdict === "code_bug" ? "code" : "data";
      if (kind === "data" && o.actions.length === 0) throw new InputError(`option ${option} of finding ${finding.id} writes nothing to review`, 409);
      if (markReviewBuilding(finding.id, option, kind)) {
        enqueueConditionTriage({ keys: [], manual: true, reason: `review of finding ${finding.id} option ${option}`, reviews: [{ finding_id: finding.id, option_id: option }] }, new Date());
      }
      res.json(reviewOf(finding.id, option));
    })
  );
  app.post(
    "/api/conditions/findings/:id/review/acknowledge",
    writeHandler((req, res) => {
      const { option } = parseBody(conditionFixReviewAcknowledgeSchema, req);
      res.json(acknowledgeReview(idParam(req), option));
    })
  );
  // What the shadow period would have sent (docs/card-triage-plan.md §1).
  app.get("/api/conditions/triage/shadow", (_req, res) => {
    res.json({ records: listShadowRecords() });
  });
  app.get(
    "/api/conditions/triage/shadow/:job/:name/:file",
    writeHandler((req, res) => {
      const job = Number(req.params.job);
      if (!Number.isInteger(job) || job <= 0) throw new InputError("job must be a positive integer");
      const file = String(req.params.file);
      // The prompt opens as text in the browser (a `text/markdown` answer is downloaded by some).
      const headers: Record<string, string> = { "cache-control": "private, no-store" };
      if (file.endsWith(".md")) headers["content-type"] = "text/plain; charset=utf-8";
      res.sendFile(shadowRecordFile(job, String(req.params.name), file), { headers });
    })
  );
  app.get("/api/conditions/auto-fixes", (_req, res) => {
    res.json(autoFixesView());
  });
  app.get("/api/conditions/:key/findings", (req, res) => {
    const key = String(req.params.key);
    const body: ConditionFindingsResponse = { findings: findingsOfKey(key), answers: answersOfKey(key) };
    res.json(body);
  });
  app.post(
    "/api/conditions/triage",
    writeHandler((req, res) => {
      const { condition_key } = parseBody(conditionTriageNowSchema, req);
      requireTriageOn();
      requireOpen(condition_key);
      res.json({ job: investigateNow(condition_key, new Date()) });
    })
  );
  app.post(
    "/api/conditions/answers",
    writeHandler((req, res) => {
      const input = parseBody(conditionAnswersSchema, req);
      requireOpen(input.condition_key);
      const answers = insertAnswers(input);
      // An answer is taken up at once (§3.6); with the triage off it waits on file.
      if (serverConfig().conditionTriage) investigateNow(input.condition_key, new Date());
      res.status(201).json({ answers });
    })
  );
  app.post(
    "/api/conditions/findings/:id/apply",
    writeHandler((req, res) => {
      const { option, dry_run } = parseBody(conditionFindingApplySchema, req);
      res.json(applyFindingByUser(idParam(req), option, dry_run, new Date()));
    })
  );
  app.post(
    "/api/conditions/findings/:id/undo",
    writeHandler((req, res) => {
      res.json({ finding: undoFinding(idParam(req)) });
    })
  );
  app.post(
    "/api/conditions/findings/:id/dismiss",
    writeHandler((req, res) => {
      res.json({ finding: dismissFinding(idParam(req)) });
    })
  );
  app.post(
    "/api/conditions/findings/:id/disclosure",
    writeHandler((req, res) => {
      const { level } = parseBody(conditionDisclosureSchema, req);
      const id = idParam(req);
      // `real`: investigated again at once, the model seeing the real figures (§2.5); checked before the choice is stored.
      if (level === "real") {
        requireTriageOn();
        requireOpen(findingById(id).condition_key);
      }
      const finding = chooseDisclosure(id, level);
      if (level === "real") investigateNow(finding.condition_key, new Date());
      res.json({ finding });
    })
  );
  app.patch(
    "/api/conditions/fix-patterns/:pattern",
    writeHandler((req, res) => {
      const pattern = String(req.params.pattern);
      if (!(TRIAGE_FIX_PATTERNS as readonly string[]).includes(pattern)) throw new InputError(`no kind of fix ${pattern}`, 404);
      res.json({ pattern: setFixPatternMode(pattern as TriageFixPattern, parseBody(triageFixPatternPatchSchema, req)) });
    })
  );
}
