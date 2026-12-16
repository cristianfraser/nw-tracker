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
  conditionTriageSnapshotRequestSchema,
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
import { investigateNow, takeTriageSnapshot, triageShouldYield } from "../conditionTriage/triageQueue.js";
import { ingestAuthMiddleware, type IngestAuthConfig } from "../ingestAuth.js";
import { InputError, writeHandler } from "../inputError.js";
import { parseBody } from "./shared.js";

function idParam(req: express.Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new InputError("id must be a positive integer");
  return id;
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
      res.status(201).json({ id, auto, finding: findingById(id) });
    })
  );

  // ── The client ──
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
      // An answer is taken up at once (§3.6).
      investigateNow(input.condition_key, new Date());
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
      const finding = chooseDisclosure(idParam(req), level);
      // `real`: investigated again at once, the model seeing the real figures (§2.5).
      if (level === "real") {
        requireOpen(finding.condition_key);
        investigateNow(finding.condition_key, new Date());
      }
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
