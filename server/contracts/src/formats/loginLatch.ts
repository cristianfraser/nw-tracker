/**
 * The rule for a site that refused the stored credential: no further login sends it until the stored
 * credential is newer than the refusal. Shared by the logins ingest makes (`ingest/src/loginLatch.ts`)
 * and the one the server makes (`server/src/fintualLoginBlock.ts`); each keeps its own file, its
 * messages and its way of asking when the credential last changed.
 */

/** `credentials`: the site refused them. `challenge`: it asked a person to confirm the login. */
export type LoginLatchKind = "credentials" | "challenge";

export type LoginLatchRecord = { at: string; message: string; kind: LoginLatchKind };

/** A latch file's text. A latch from before the kind existed is a credentials one. Throws on anything else. */
export function parseLoginLatch(text: string, file: string): LoginLatchRecord {
  // json-ok: at is checked below and throws; kind and message are read with defaults
  const parsed = JSON.parse(text) as Partial<LoginLatchRecord>;
  if (typeof parsed.at !== "string" || Number.isNaN(Date.parse(parsed.at))) {
    throw new Error(`${file} is not a login latch (expected {"at": ISO date, "message": string}); delete it if stale.`);
  }
  return { at: parsed.at, message: String(parsed.message ?? ""), kind: parsed.kind === "challenge" ? "challenge" : "credentials" };
}

/** A latch as its file holds it. */
export function loginLatchText(latch: LoginLatchRecord): string {
  return `${JSON.stringify(latch, null, 2)}\n`;
}

/** Whether the stored credential was changed after the refusal (`null`: unknown when, so no). A confirmation is not answered by a new credential. */
export function credentialReplacedSince(latch: LoginLatchRecord, modifiedAt: Date | null): modifiedAt is Date {
  return latch.kind === "credentials" && modifiedAt !== null && modifiedAt.getTime() > Date.parse(latch.at);
}
