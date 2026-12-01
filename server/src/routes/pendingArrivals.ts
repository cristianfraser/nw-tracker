/** Money requested and not landed yet (`pendingArrivals.ts`): closing one by hand. */
import type express from "express";
import { cancelPendingArrivalSchema } from "nw-tracker-contracts/requests/pendingArrivals";
import { cancelPendingArrivalByHand } from "../pendingArrivals.js";
import { InputError, writeHandler } from "../inputError.js";
import { parseBody } from "./shared.js";

export function registerPendingArrivalRoutes(app: express.Express): void {
  // Money that will not arrive, from a source with no cancellation mail (a manual arrival, a dollar
  // request whose cancellation layout is unseen): 404 for an unknown id, 409 once no longer pending.
  app.post(
    "/api/pending-arrivals/:id/cancel",
    writeHandler((req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw new InputError("id must be a positive integer");
      const { note } = parseBody(cancelPendingArrivalSchema, req);
      res.json(cancelPendingArrivalByHand(id, note ?? null));
    })
  );
}
