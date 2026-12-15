/**
 * Google Drive for the `cfraser/` backup: OAuth tokens and the handful of Drive v3 calls the backup
 * needs, over plain `fetch` (injectable for tests). Every answer is checked against its schema and
 * anything else throws. Scope `drive.file`: the app sees only the files it created.
 *
 * The OAuth client and its refresh token live in one Keychain item (`nw-tracker-google-drive` /
 * `oauth`, base64 of a JSON object), written by `npm run backup:drive-auth` in the server's GUI
 * session (`googleDriveAuthMain.ts`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { z } from "zod";
import { readKeychainSecret } from "../keychain.js";

export const DRIVE_KEYCHAIN_SERVICE = "nw-tracker-google-drive";
export const DRIVE_KEYCHAIN_ACCOUNT = "oauth";
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** 16 MiB: a multiple of 256 KiB. */
const UPLOAD_CHUNK_BYTES = 64 * 256 * 1024;
const REAUTH = "run `npm run backup:drive-auth -w nw-tracker-ingest` in a Terminal on the server (GUI session)";

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

const driveCredentialsSchema = z.object({ client_id: z.string().min(1), client_secret: z.string().min(1), refresh_token: z.string().min(1) });
export type DriveCredentials = z.infer<typeof driveCredentialsSchema>;

/** The Keychain value: base64 of the JSON, so it holds no quote or space `security -i` would need escaped. */
export function encodeDriveCredentials(c: DriveCredentials): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64");
}

export function decodeDriveCredentials(value: string): DriveCredentials {
  if (!/^[A-Za-z0-9+/]+=*$/.test(value)) throw new Error(`Google Drive: the Keychain item ${DRIVE_KEYCHAIN_SERVICE} is not base64 — ${REAUTH}`);
  return parseJsonWith(driveCredentialsSchema, Buffer.from(value, "base64").toString("utf8"), `Google Drive Keychain item ${DRIVE_KEYCHAIN_SERVICE}`);
}

export function loadDriveCredentials(): DriveCredentials {
  return decodeDriveCredentials(readKeychainSecret(DRIVE_KEYCHAIN_SERVICE, DRIVE_KEYCHAIN_ACCOUNT));
}

/**
 * Write the credentials to the Keychain through `security -i` (commands on stdin: the secret never
 * reaches a process argument list), then read the item back and require the same value.
 */
export function storeDriveCredentials(c: DriveCredentials): void {
  const value = encodeDriveCredentials(c);
  const res = spawnSync("security", ["-i"], { input: `add-generic-password -U -s ${DRIVE_KEYCHAIN_SERVICE} -a ${DRIVE_KEYCHAIN_ACCOUNT} -w ${value}\n`, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`Google Drive: security -i exited ${res.status ?? "by signal"} writing ${DRIVE_KEYCHAIN_SERVICE}: ${res.stderr.trim()}`);
  if (readKeychainSecret(DRIVE_KEYCHAIN_SERVICE, DRIVE_KEYCHAIN_ACCOUNT) !== value) throw new Error(`Google Drive: the Keychain item ${DRIVE_KEYCHAIN_SERVICE} does not read back as written`);
}

const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional() });
const tokenErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() });

/** POST a token request; `invalid_grant` (revoked or expired refresh token) names the re-auth command. */
export async function requestToken(fetcher: Fetcher, form: Record<string, string>): Promise<z.infer<typeof tokenSchema>> {
  const res = await fetcher(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  const text = await res.text();
  if (!res.ok) {
    const err = tokenErrorSchema.safeParse(safeJson(text));
    if (err.success && err.data.error === "invalid_grant") throw new Error(`Google Drive: the refresh token was refused (invalid_grant: revoked, or expired) — ${REAUTH}`);
    throw new Error(`Google Drive: token request answered ${res.status}: ${err.success ? `${err.data.error} ${err.data.error_description ?? ""}`.trim() : text.slice(0, 200)}`);
  }
  return parseJsonWith(tokenSchema, text, "Google Drive token answer");
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text); // json-ok: an error body, read only to name the error; its schema is checked by the caller
  } catch {
    return null;
  }
}

const fileSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  size: z.string().regex(/^\d+$/).optional(),
  sha256Checksum: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  appProperties: z.record(z.string(), z.string()).optional(),
});
export type DriveFile = z.infer<typeof fileSchema>;
const fileListSchema = z.object({ files: z.array(fileSchema), nextPageToken: z.string().optional() });
const FILE_FIELDS = "id,name,size,sha256Checksum,appProperties";

/** A Drive session: one access token, the calls the backup makes. */
export class DriveClient {
  private constructor(
    private readonly fetcher: Fetcher,
    private readonly token: string
  ) {}

  static async open(credentials: DriveCredentials, fetcher: Fetcher = fetch): Promise<DriveClient> {
    const { access_token } = await requestToken(fetcher, {
      grant_type: "refresh_token",
      client_id: credentials.client_id,
      client_secret: credentials.client_secret,
      refresh_token: credentials.refresh_token,
    });
    return new DriveClient(fetcher, access_token);
  }

  private async call(url: string, init: RequestInit, what: string): Promise<Response> {
    const res = await this.fetcher(url, { ...init, headers: { authorization: `Bearer ${this.token}`, ...init.headers } });
    if (!res.ok) throw new Error(`Google Drive: ${what} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  private async json<S extends z.ZodType>(schema: S, url: string, init: RequestInit, what: string): Promise<z.output<S>> {
    const res = await this.call(url, init, what);
    return parseJsonWith(schema, await res.text(), `Google Drive ${what}`);
  }

  /** Every file the query matches (not trashed), all pages. */
  async list(query: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ q: `(${query}) and trashed = false`, fields: `nextPageToken,files(${FILE_FIELDS})`, pageSize: "1000", spaces: "drive" });
      if (pageToken) params.set("pageToken", pageToken);
      const page = await this.json(fileListSchema, `${FILES_URL}?${params.toString()}`, { method: "GET" }, "file list");
      out.push(...page.files);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** The app's folder of that name, created when it has none; two of them throws. */
  async folder(name: string, opts: { create: boolean }): Promise<string | null> {
    if (/['\\]/.test(name)) throw new Error(`Google Drive: folder name ${name} needs quoting`);
    const found = await this.list(`mimeType = '${FOLDER_MIME}' and name = '${name}' and 'root' in parents`);
    if (found.length > 1) throw new Error(`Google Drive: ${found.length} folders named ${name}; keep one`);
    const only = found[0];
    if (only) return only.id;
    if (!opts.create) return null;
    const created = await this.json(fileSchema, `${FILES_URL}?fields=${FILE_FIELDS}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, mimeType: FOLDER_MIME }) }, "folder create");
    return created.id;
  }

  /** The files directly in a folder. */
  async filesIn(folderId: string): Promise<DriveFile[]> {
    if (!/^[A-Za-z0-9_-]+$/.test(folderId)) throw new Error(`Google Drive: unexpected folder id ${folderId}`);
    return this.list(`'${folderId}' in parents`);
  }

  /** A resumable upload of one file's bytes into the folder; the stored size must be the bytes sent. */
  async upload(folderId: string, name: string, content: Buffer, appProperties: Record<string, string>): Promise<DriveFile> {
    const start = await this.call(
      `${UPLOAD_URL}?uploadType=resumable&fields=${FILE_FIELDS}`,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=UTF-8", "x-upload-content-type": "application/octet-stream", "x-upload-content-length": String(content.length) },
        body: JSON.stringify({ name, parents: [folderId], appProperties }),
      },
      `upload start of ${name}`
    );
    const session = start.headers.get("location");
    if (!session?.startsWith("https://")) throw new Error(`Google Drive: the upload of ${name} named no session URL`);
    // In chunks (a multiple of 256 KiB, as the resumable protocol wants): each request is short, so
    // no single one runs into fetch's or Drive's time limits on a slow uplink.
    let offset = 0;
    for (;;) {
      const end = Math.min(offset + UPLOAD_CHUNK_BYTES, content.length);
      const res = await this.fetcher(session, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/octet-stream",
          "content-range": content.length === 0 ? "bytes */0" : `bytes ${offset}-${end - 1}/${content.length}`,
        },
        body: new Uint8Array(content.subarray(offset, end)),
      });
      if (res.status === 308) {
        const range = res.headers.get("range");
        const received = range == null ? 0 : Number(/^bytes=0-(\d+)$/.exec(range)?.[1] ?? Number.NaN) + 1;
        if (!Number.isInteger(received) || received <= offset || received > content.length) throw new Error(`Google Drive: the upload of ${name} answered range ${range ?? "none"} after byte ${end}`);
        offset = received;
        continue;
      }
      if (!res.ok) throw new Error(`Google Drive: upload of ${name} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const stored = parseJsonWith(fileSchema, await res.text(), `Google Drive upload of ${name}`);
      if (stored.size !== String(content.length)) throw new Error(`Google Drive: ${name} stored as ${stored.size ?? "?"} bytes, ${content.length} sent`);
      return stored;
    }
  }

  /** sha256 of a stored file's bytes, downloaded as a stream. */
  async sha256Of(fileId: string): Promise<{ sha256: string; bytes: number }> {
    const res = await this.call(`${FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, { method: "GET" }, `download of ${fileId}`);
    if (!res.body) throw new Error(`Google Drive: the download of ${fileId} has no body`);
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of res.body) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    return { sha256: hash.digest("hex"), bytes };
  }

  /** The bytes of a small stored file (a manifest). */
  async download(fileId: string): Promise<Buffer> {
    const res = await this.call(`${FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, { method: "GET" }, `download of ${fileId}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async setAppProperties(fileId: string, appProperties: Record<string, string>): Promise<void> {
    await this.json(fileSchema, `${FILES_URL}/${encodeURIComponent(fileId)}?fields=${FILE_FIELDS}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ appProperties }) }, `update of ${fileId}`);
  }

  /** To the Drive trash (emptied by Google after 30 days), never deleted outright. */
  async trash(fileId: string): Promise<void> {
    await this.json(fileSchema, `${FILES_URL}/${encodeURIComponent(fileId)}?fields=${FILE_FIELDS}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ trashed: true }) }, `trash of ${fileId}`);
  }
}
