/** Grocery catalog (/flows/expenses/groceries): summary, classification, price history. */
import express from "express";
import { groceryInflation } from "../groceryInflation.js";
import {
  classifyGroceryGroups,
  deleteGroceryBrand,
  ensureGroceryBrand,
  GroceryAliasConflictError,
  groceryProductDetail,
  groceryProductHistory,
  listGroceryBrands,
  listGroceryProducts,
  listGroceryReceiptItems,
  listGroceryReceipts,
  listUnclassifiedGroups,
  mergeGroceryProducts,
  renameGroceryBrand,
  updateGroceryAliasConfig,
  updateGroceryProductBaseUnit,
} from "../groceryProducts.js";
import {
  groceryAliasPatchSchema,
  groceryBrandNameSchema,
  groceryClassifySchema,
  groceryProductMergeSchema,
  groceryProductPatchSchema,
} from "nw-tracker-contracts/requests/groceries";
import {
  groceryReceiptPhotoThumbnail,
  IngestServiceUnavailable,
  listGroceryReceiptPhotos,
  removeGroceryReceiptPhoto,
  retryGroceryReceiptPhoto,
  uploadGroceryReceiptPhoto,
} from "../groceryReceiptUploads.js";
import { InputError, writeHandler } from "../inputError.js";
import { uploadSingle } from "../uploadMiddleware.js";
import { parseBody } from "./shared.js";

/** The ingest service down is a 503 the page words; everything else goes on. */
function answeringUnavailable(
  fn: (req: express.Request, res: express.Response) => Promise<void>
): (req: express.Request, res: express.Response) => Promise<void> {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof IngestServiceUnavailable && !res.headersSent) {
        res.status(503).json({ error: err.message, reason: "ingest_unavailable" });
        return;
      }
      throw err;
    }
  };
}

/** The browser's last-modified instant for the file, sent as a multipart field (ISO), or none. */
function lastModifiedField(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw new InputError("last_modified must be an ISO instant");
  }
  return new Date(raw).toISOString();
}

function idParam(raw: unknown): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function registerGroceriesRoutes(app: express.Express): void {
  app.get("/api/groceries/summary", (_req, res) => {
    res.json({
      unclassified: listUnclassifiedGroups(),
      products: listGroceryProducts(),
      receipts: listGroceryReceipts(),
    });
  });

  app.get("/api/groceries/inflation", (_req, res) => {
    res.json(groceryInflation());
  });

  // A product merged into another is gone: 404, which the page reads as «close its detail».
  app.get("/api/groceries/products/:id", writeHandler((req, res) => {
    const id = idParam(req.params.id);
    if (id == null) {
      res.status(400).json({ error: "invalid product id" });
      return;
    }
    res.json(groceryProductDetail(id));
  }));

  app.patch("/api/groceries/products/:id", writeHandler((req, res) => {
    const id = idParam(req.params.id);
    if (id == null) {
      res.status(400).json({ error: "invalid product id or base_unit" });
      return;
    }
    updateGroceryProductBaseUnit(id, parseBody(groceryProductPatchSchema, req).base_unit);
    res.json(groceryProductDetail(id));
  }));

  app.post("/api/groceries/products/:id/merge", writeHandler((req, res) => {
    const id = idParam(req.params.id);
    if (id == null) {
      res.status(400).json({ error: "invalid product ids" });
      return;
    }
    res.json(mergeGroceryProducts(id, parseBody(groceryProductMergeSchema, req).into_product_id));
  }));

  app.patch("/api/groceries/aliases/:id", writeHandler((req, res) => {
    const id = idParam(req.params.id);
    if (id == null) {
      res.status(400).json({ error: "invalid alias id" });
      return;
    }
    updateGroceryAliasConfig(id, parseBody(groceryAliasPatchSchema, req));
    res.json({ ok: true });
  }));

  app.get("/api/groceries/brands", (_req, res) => {
    res.json({ brands: listGroceryBrands() });
  });

  app.post("/api/groceries/brands", writeHandler((req, res) => {
    const { name } = parseBody(groceryBrandNameSchema, req);
    res.json({ id: ensureGroceryBrand(name), name });
  }));

  app.patch("/api/groceries/brands/:id", writeHandler((req, res) => {
    const id = idParam(req.params.id);
    if (id == null) {
      res.status(400).json({ error: "invalid id or name" });
      return;
    }
    renameGroceryBrand(id, parseBody(groceryBrandNameSchema, req).name);
    res.json({ ok: true });
  }));

  app.delete("/api/groceries/brands/:id", (req, res) => {
    const id = idParam(req.params.id);
    if (id == null) {
      res.status(400).json({ error: "invalid brand id" });
      return;
    }
    deleteGroceryBrand(id);
    res.json({ ok: true });
  });

  app.get("/api/groceries/products/:id/history", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "invalid product id" });
      return;
    }
    res.json(groceryProductHistory(id));
  });

  app.get("/api/groceries/receipts/:id/items", (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "invalid receipt id" });
      return;
    }
    res.json({ items: listGroceryReceiptItems(id) });
  });

  app.post("/api/groceries/classify", writeHandler((req, res) => {
    const body = parseBody(groceryClassifySchema, req);
    try {
      res.json(
        classifyGroceryGroups({
          store_chain: body.store_chain,
          targets: body.targets,
          product_id: body.product_id ?? undefined,
          new_product_name: body.new_product_name ?? undefined,
        })
      );
    } catch (e) {
      if (e instanceof GroceryAliasConflictError) {
        res.status(409).json({ error: e.message });
        return;
      }
      throw e;
    }
  }));

  // Receipt photos (the ingest service keeps the documents; groceryReceiptUploads.ts).
  app.get("/api/groceries/receipt-photos", writeHandler(answeringUnavailable(async (_req, res) => {
    res.json(await listGroceryReceiptPhotos(new Date()));
  })));

  app.post(
    "/api/groceries/receipt-photos",
    uploadSingle("file") as unknown as express.RequestHandler,
    writeHandler(answeringUnavailable(async (req, res) => {
      const f = req.file;
      if (!f) throw new InputError("file is required");
      const body = req.body as Record<string, unknown> | undefined;
      res.json(await uploadGroceryReceiptPhoto(f, lastModifiedField(body?.last_modified), new Date()));
    }))
  );

  app.get("/api/groceries/receipt-photos/:dir/thumbnail", writeHandler(answeringUnavailable(async (req, res) => {
    const bytes = await groceryReceiptPhotoThumbnail(String(req.params.dir));
    res.type("image/jpeg").set("Cache-Control", "private, max-age=86400").send(bytes);
  })));

  app.post("/api/groceries/receipt-photos/:dir/retry", writeHandler(answeringUnavailable(async (req, res) => {
    res.json({ import: await retryGroceryReceiptPhoto(String(req.params.dir), new Date()) });
  })));

  app.delete("/api/groceries/receipt-photos/:dir", writeHandler(answeringUnavailable(async (req, res) => {
    await removeGroceryReceiptPhoto(String(req.params.dir));
    res.json({ ok: true });
  })));
}
