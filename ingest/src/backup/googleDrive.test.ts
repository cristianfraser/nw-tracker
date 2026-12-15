import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeDriveCredentials, DriveClient, encodeDriveCredentials, requestToken, type Fetcher } from "./googleDrive.js";

const CREDS = { client_id: "synthetic.apps.googleusercontent.com", client_secret: "synthetic-secret", refresh_token: "1//synthetic" };

type Call = { url: string; method: string; body: unknown };

/** A fake Google: answers by URL and method, records every call. */
function fakeGoogle(handler: (call: Call) => Response): { fetcher: Fetcher; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: Fetcher = async (url, init) => {
    const call = { url, method: init?.method ?? "GET", body: init?.body };
    calls.push(call);
    return handler(call);
  };
  return { fetcher, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("Drive credentials", () => {
  it("round-trip through the base64 Keychain value, which holds nothing security -i must quote", () => {
    const value = encodeDriveCredentials(CREDS);
    expect(value).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(decodeDriveCredentials(value)).toEqual(CREDS);
    expect(() => decodeDriveCredentials("not base64!")).toThrow(/backup:drive-auth/);
  });
});

describe("requestToken", () => {
  it("names the re-auth command when the refresh token is refused", async () => {
    const { fetcher } = fakeGoogle(() => json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400));
    await expect(requestToken(fetcher, { grant_type: "refresh_token" })).rejects.toThrow(/invalid_grant.*backup:drive-auth/);
  });
  it("refuses an answer without an access token", async () => {
    const { fetcher } = fakeGoogle(() => json({ token_type: "Bearer" }));
    await expect(requestToken(fetcher, { grant_type: "refresh_token" })).rejects.toThrow(/access_token/);
  });
});

describe("DriveClient", () => {
  it("uploads resumably in chunks, refuses a stored size that differs, and hashes a download as a stream", async () => {
    const content = randomBytes(20 * 1024 * 1024);
    let storedSize = String(content.length);
    let received = 0;
    const { fetcher, calls } = fakeGoogle((call) => {
      if (call.url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "synthetic-access" });
      if (call.url.includes("uploadType=resumable")) {
        received = 0;
        return new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/session/1" } });
      }
      if (call.url === "https://www.googleapis.com/upload/session/1") {
        received += call.body instanceof Uint8Array ? call.body.length : 0;
        return received < content.length ? new Response(null, { status: 308, headers: { range: `bytes=0-${received - 1}` } }) : json({ id: "file1", name: "x.enc", size: storedSize });
      }
      if (call.url.endsWith("/files/file1?alt=media")) return new Response(content);
      return json({ error: "unexpected" }, 404);
    });
    const drive = await DriveClient.open(CREDS, fetcher);
    expect((await drive.upload("folder1", "x.enc", content, { kind: "full" })).id).toBe("file1");
    const start = calls.find((c) => c.url.includes("uploadType=resumable"));
    expect(JSON.parse(String(start?.body))).toEqual({ name: "x.enc", parents: ["folder1"], appProperties: { kind: "full" } });
    expect(calls.filter((c) => c.url.endsWith("/session/1")).length).toBe(2);
    expect(await drive.sha256Of("file1")).toEqual({ sha256: createHash("sha256").update(content).digest("hex"), bytes: content.length });
    storedSize = "4999";
    await expect(drive.upload("folder1", "x.enc", content, {})).rejects.toThrow(/4999 bytes, 20971520 sent/);
  });

  it("lists every page, leaves trashed files out by query, and refuses two folders of one name", async () => {
    const { fetcher, calls } = fakeGoogle((call) => {
      if (call.url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "a" });
      const q = new URL(call.url).searchParams;
      if (q.get("q")?.includes("in parents") && q.get("q")?.includes("folder1")) {
        return q.get("pageToken") ? json({ files: [{ id: "b", name: "b" }] }) : json({ files: [{ id: "a", name: "a" }], nextPageToken: "p2" });
      }
      return json({ files: [{ id: "f1", name: "n" }, { id: "f2", name: "n" }] });
    });
    const drive = await DriveClient.open(CREDS, fetcher);
    expect((await drive.filesIn("folder1")).map((f) => f.id)).toEqual(["a", "b"]);
    expect(calls.every((c) => !c.url.includes("/files?") || new URL(c.url).searchParams.get("q")?.includes("trashed = false"))).toBe(true);
    await expect(drive.folder("n", { create: true })).rejects.toThrow(/2 folders named n/);
  });

  it("refuses an answer that is not a Drive file", async () => {
    const { fetcher } = fakeGoogle((call) => (call.url.startsWith("https://oauth2") ? json({ access_token: "a" }) : json({ files: [{ name: "no id" }] })));
    const drive = await DriveClient.open(CREDS, fetcher);
    await expect(drive.filesIn("folder1")).rejects.toThrow(/Google Drive file list/);
  });
});
