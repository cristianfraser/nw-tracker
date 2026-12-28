/** Mirror-pair admin: candidates, batch conversion, rejection, undo of the pairs already made (/panel/mirror-pairs). */
import express from "express";
import { writeHandler } from "../inputError.js";
import {
  convertMirrorPairs,
  MirrorConvertStaleError,
  MirrorPairConflictError,
  rejectMirrorPairs,
  unrejectMirrorPairs,
} from "../movementMirrorConvert.js";
import { movementWrite } from "../movementWrites.js";
import { ccPaymentMirrorsRequestSchema, mirrorPairsRequestSchema, undoAutomaticMirrorRequestSchema, undoConfirmedMirrorRequestSchema, unlinkHandDepositRequestSchema } from "nw-tracker-contracts/requests/mirrors";
import { depositsWaitingForDebit } from "../depositDebitPairs.js";
import { unlinkHandDeposit } from "../handDepositLinks.js";
import { parseBody } from "./shared.js";
import { mirrorLegName } from "../mirrorLegName.js";
import { listMirrorPairCandidates, listRejectedMirrorPairs } from "../movementMirrorPairs.js";
import { buildMirrorPairsPanel } from "../movementMirrorPanel.js";
import { undoAutomaticMirrorPair } from "../automaticMirrorSettle.js";
import { listAutomaticMirrorPairs, listConfirmedMirrorPairs, undoConfirmedMirrorPair } from "../confirmedMirrorPairs.js";
import {
  convertCcPaymentMirrors,
  listCcPaymentMirrorCandidates,
} from "../ccPaymentMirrors.js";

/** Answers with what `convert` made; a pair that is stale or whose legs conflict is a 409 that says which. */
function sendConversion(res: express.Response, convert: () => unknown): void {
  try {
    res.json(convert());
  } catch (e) {
    if (e instanceof MirrorConvertStaleError) {
      res.status(409).json({ error: e.message, pair: e.pair });
      return;
    }
    if (e instanceof MirrorPairConflictError) {
      res.status(409).json({ error: e.message, refused: e.refused });
      return;
    }
    throw e;
  }
}

export function registerMovementMirrorsRoutes(app: express.Express): void {
  app.get("/api/movement-mirrors/candidates", (_req, res) => {
    // A deposit another debit may have paid too is no batch approval, also when that one is outside this list's days.
    const waiting = depositsWaitingForDebit();
    res.json(
      buildMirrorPairsPanel(
        listMirrorPairCandidates().map((p) => (waiting.has(p.in.movement_id) ? { ...p, confidence: "ambiguous" as const } : p)),
        listCcPaymentMirrorCandidates().map(({ out: { note: _note, ...out }, ...p }) => ({ ...p, out: { ...out, name: mirrorLegName({ id: out.movement_id, account_id: out.account_id }) } })),
        listRejectedMirrorPairs(),
        listAutomaticMirrorPairs(),
        listConfirmedMirrorPairs()
      )
    );
  });

  app.post("/api/movement-mirrors/convert", writeHandler((req, res) => {
    const { pairs } = parseBody(mirrorPairsRequestSchema, req);
    sendConversion(res, () => movementWrite(() => convertMirrorPairs(pairs)));
  }));

  app.post("/api/movement-mirrors/convert-cc-payments", writeHandler((req, res) => {
    const refs = parseBody(ccPaymentMirrorsRequestSchema, req).pairs.map((p) => ({
      out_movement_id: p.out_movement_id,
      statement_line_id: p.statement_line_id ?? null,
      statement_id: p.statement_id ?? null,
    }));
    // A pair that is no longer a candidate (or is blocked) is an `InputError` → 409; a failing
    // conversion is a 500.
    res.json(convertCcPaymentMirrors(refs));
  }));

  app.post("/api/movement-mirrors/reject", writeHandler((req, res) => {
    const { pairs } = parseBody(mirrorPairsRequestSchema, req);
    res.json(movementWrite(() => rejectMirrorPairs(pairs)));
  }));

  app.post("/api/movement-mirrors/undo-automatic", writeHandler((req, res) => {
    const { transfer_movement_id } = parseBody(undoAutomaticMirrorRequestSchema, req);
    res.json(movementWrite(() => undoAutomaticMirrorPair(transfer_movement_id)));
  }));

  app.post("/api/movement-mirrors/undo-confirmed", writeHandler((req, res) => {
    const { transfer_movement_id, pair_with_movement_id } = parseBody(undoConfirmedMirrorRequestSchema, req);
    sendConversion(res, () => undoConfirmedMirrorPair(transfer_movement_id, pair_with_movement_id ?? null));
  }));

  app.post("/api/movement-mirrors/unlink-deposit", writeHandler((req, res) => {
    res.json(unlinkHandDeposit(parseBody(unlinkHandDepositRequestSchema, req)));
  }));

  app.post("/api/movement-mirrors/unreject", writeHandler((req, res) => {
    const { pairs } = parseBody(mirrorPairsRequestSchema, req);
    res.json(movementWrite(() => unrejectMirrorPairs(pairs)));
  }));

}
