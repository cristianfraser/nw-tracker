import { z } from "zod";

/**
 * Receipt photos uploaded in the app (the groceries page). The ingest service owns the documents:
 * the server forwards each upload and each action, and reads the list from it.
 *
 *   server → feeder  POST   <feeder>/grocery-receipts                       upload → answer
 *   server → feeder  GET    <feeder>/grocery-receipts                       the staged documents
 *   server → feeder  GET    <feeder>/grocery-receipts/<dir>/thumbnail       image/jpeg
 *   server → feeder  POST   <feeder>/grocery-receipts/<dir>/retry           read it again
 *   server → feeder  POST   <feeder>/grocery-receipts/<dir>/remove          set it aside
 *
 * An upload is filed like a photo dropped in the grocery inbox (one staged dir per document,
 * named by the file's sha256); the import reads it at the next grocery import.
 */
export const GROCERY_RECEIPTS_FEEDER_PATH = "/grocery-receipts";

export const groceryReceiptUploadRequestSchema = z
  .object({
    filename: z.string().min(1).max(512),
    /** The file's last-modified instant as the browser saw it (orders the staged dirs), or null. */
    last_modified: z.string().datetime({ offset: true }).nullable(),
    content_base64: z.string().min(1),
  })
  .strict();
export type GroceryReceiptUploadRequest = z.infer<typeof groceryReceiptUploadRequestSchema>;

/** `staged`: filed now; `duplicate`: the same bytes are already filed, as `dir`. */
export const groceryReceiptUploadAnswerSchema = z
  .object({
    status: z.enum(["staged", "duplicate"]),
    dir: z.string().min(1),
  })
  .strict();
export type GroceryReceiptUploadAnswer = z.infer<typeof groceryReceiptUploadAnswerSchema>;

/**
 * Where a staged receipt document stands. `waiting`: not read or not sent yet (or waiting for its
 * card line); `failed`: the parser could not read it (`error`); `imported`: the server took it
 * (`receipt_id`); `duplicate`: another document of the same receipt owns it.
 */
export const GROCERY_RECEIPT_UPLOAD_STATES = ["waiting", "failed", "imported", "duplicate"] as const;
export type GroceryReceiptUploadState = (typeof GROCERY_RECEIPT_UPLOAD_STATES)[number];

export const groceryStagedReceiptSchema = z
  .object({
    dir: z.string().min(1),
    source: z.enum(["photo", "pdf"]),
    original_name: z.string().nullable(),
    /** When it was filed (ISO instant). */
    staged_at: z.string().nullable(),
    state: z.enum(GROCERY_RECEIPT_UPLOAD_STATES),
    error: z.string().nullable(),
    receipt_id: z.number().int().positive().nullable(),
    imported_at: z.string().nullable(),
  })
  .strict();
export type GroceryStagedReceipt = z.infer<typeof groceryStagedReceiptSchema>;

export const groceryStagedReceiptsSchema = z.object({ receipts: z.array(groceryStagedReceiptSchema) }).strict();

/** A refusal by the feeder: 400 `unsupported_file`, 404 `unknown_receipt`, 409 `not_failed` / `imported`. */
export const groceryReceiptRefusalSchema = z
  .object({
    error: z.enum(["unsupported_file", "unknown_receipt", "not_failed", "imported"]),
    message: z.string(),
  })
  .strict();
export type GroceryReceiptRefusal = z.infer<typeof groceryReceiptRefusalSchema>;

/** A staged dir's name as the feeder makes it: `<YYYY-MM-DD>-<photo|pdf>-<12 hex>` (never a path). */
export const GROCERY_STAGED_DIR_RE = /^\d{4}-\d{2}-\d{2}-(photo|pdf)-[0-9a-f]{12}$/;

/* ---------- The server's API for the groceries page (`/api/groceries/receipt-photos`) ---------- */

/** The import the server asked for after an upload or a retry: queued as the hourly poll's «imports» unit, or why not. */
export const groceryReceiptImportStartSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("queued"), job_id: z.number().int().positive() }).strict(),
  z.object({ status: z.literal("not_started"), reason: z.literal("scheduler_off") }).strict(),
]);
export type GroceryReceiptImportStart = z.infer<typeof groceryReceiptImportStartSchema>;

/** The receipt an imported document became, as the receipts table shows it. */
export const groceryReceiptPhotoReceiptSchema = z
  .object({
    id: z.number().int().positive(),
    purchased_at: z.string().nullable(),
    store_chain: z.string(),
    branch: z.string().nullable(),
    total_clp: z.number(),
  })
  .strict();

export const groceryReceiptPhotoSchema = groceryStagedReceiptSchema
  .extend({ receipt: groceryReceiptPhotoReceiptSchema.nullable() })
  .strict();
export type GroceryReceiptPhoto = z.infer<typeof groceryReceiptPhotoSchema>;

/**
 * `GET /api/groceries/receipt-photos`: the staged photo and PDF receipts — every one waiting or
 * failed, and those imported in the last `GROCERY_RECEIPT_PHOTOS_RECENT_DAYS` days — newest first,
 * and whether an import is queued or running.
 */
export const groceryReceiptPhotosPayloadSchema = z
  .object({
    photos: z.array(groceryReceiptPhotoSchema),
    import: z
      .object({ state: z.enum(["idle", "queued", "running"]), job_id: z.number().int().positive().nullable() })
      .strict(),
  })
  .strict();
export type GroceryReceiptPhotosPayload = z.infer<typeof groceryReceiptPhotosPayloadSchema>;

export const GROCERY_RECEIPT_PHOTOS_RECENT_DAYS = 30;

/** `POST /api/groceries/receipt-photos` (multipart `file`, optional `last_modified`). */
export const groceryReceiptPhotoUploadResultSchema = groceryReceiptUploadAnswerSchema
  .extend({ import: groceryReceiptImportStartSchema.nullable() })
  .strict();
export type GroceryReceiptPhotoUploadResult = z.infer<typeof groceryReceiptPhotoUploadResultSchema>;
