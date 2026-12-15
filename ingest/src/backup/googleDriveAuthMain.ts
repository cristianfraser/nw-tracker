/**
 * Give the `cfraser/` backup access to Google Drive, once (and again if the token is ever refused):
 *
 *   npm run backup:drive-auth -w nw-tracker-ingest
 *
 * Run it by hand in a Terminal on the server (the GUI session: the Keychain is locked over SSH). It
 * asks for the OAuth client's id and secret (Google Cloud Console → a «Desktop app» client; the
 * secret is typed without echo), opens the consent page in the browser with a loopback redirect
 * (PKCE, scope `drive.file`: the app sees only the files it creates), takes the code from the
 * redirect, exchanges it for a refresh token and stores client and token in the Keychain item
 * `nw-tracker-google-drive` / `oauth` (`storeDriveCredentials`, never on argv). Then it opens a Drive
 * session with what it stored and creates the backup folder, to prove it works. Nothing secret is
 * printed.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import readline from "node:readline";
import { Writable } from "node:stream";
import { CFRASER_BACKUP_FOLDER } from "./cfraserBackup.js";
import { DRIVE_SCOPE, DriveClient, loadDriveCredentials, requestToken, storeDriveCredentials } from "./googleDrive.js";

function ask(question: string, opts: { hidden: boolean }): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _enc, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      if (opts.hidden) process.stdout.write("\n");
      resolve(answer.trim());
    });
    muted = opts.hidden;
  });
}

/** Wait for Google's redirect to the loopback port; resolves with the code once the state matches. */
function waitForCode(server: http.Server, state: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no answer from the consent page within 10 minutes")), 10 * 60_000);
    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      if (url.searchParams.get("state") !== state) {
        res.writeHead(400).end("State does not match; close this tab.");
        return;
      }
      clearTimeout(timer);
      if (error || !code) {
        res.writeHead(400).end("Access was not granted; close this tab.");
        reject(new Error(`the consent page answered ${error ?? "without a code"}`));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("nw-tracker has Drive access. You can close this tab.");
      resolve(code);
    });
  });
}

async function main(): Promise<void> {
  const clientId = await ask("OAuth client ID: ", { hidden: false });
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error("that does not look like an OAuth client ID (…apps.googleusercontent.com)");
  const clientSecret = await ask("OAuth client secret (not shown): ", { hidden: true });
  if (clientSecret.length < 10) throw new Error("the client secret is empty or too short");

  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address == null || typeof address === "string") throw new Error("the loopback server has no port");
  const redirectUri = `http://127.0.0.1:${address.port}`;
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(16).toString("hex");
  const consent = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  for (const [k, v] of Object.entries({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: DRIVE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
  })) {
    consent.searchParams.set(k, v);
  }
  const codePromise = waitForCode(server, state);
  console.log("Opening the consent page in the browser (if it does not open, paste this URL):");
  console.log(consent.toString());
  spawn("open", [consent.toString()], { stdio: "ignore", detached: true }).unref();
  let code: string;
  try {
    code = await codePromise;
  } finally {
    server.close();
  }

  const token = await requestToken(fetch, { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret, code_verifier: verifier });
  if (!token.refresh_token) throw new Error("Google sent no refresh token; remove the app's access at myaccount.google.com/permissions and run this again");
  storeDriveCredentials({ client_id: clientId, client_secret: clientSecret, refresh_token: token.refresh_token });
  console.log("Stored in the Keychain item nw-tracker-google-drive.");

  const drive = await DriveClient.open(loadDriveCredentials());
  await drive.folder(CFRASER_BACKUP_FOLDER, { create: true });
  console.log(`Drive works: the folder ${CFRASER_BACKUP_FOLDER} is there. The nightly cfraser backup can run.`);
}

main().catch((e: unknown) => {
  console.error(`backup:drive-auth: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
