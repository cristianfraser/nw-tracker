/**
 * Sign in to Fintual and keep its session in the Keychain, where the wallet and catalog reads
 * and the server's Fintual poll take it from (`session.ts`, `sessionBrowser.ts`).
 *
 *   npm run fetch:fintual-session -w nw-tracker-ingest                    # the e-mail npm run setup kept
 *   npm run fetch:fintual-session -w nw-tracker-ingest -- --email=me@example.com
 *
 * The password is the Keychain's (`nw-tracker-fintual`, account = the e-mail; `npm run setup` stores
 * it). Run at a terminal, a Chrome window shows the sign-in and a one-time code is asked here; run
 * unattended, the window is off-screen and the code is read from the mail. The reads renew the session
 * themselves; nothing schedules this: run it again when a Fintual step says the session has ended.
 */
import readline from "node:readline/promises";
import { log } from "../log.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { loadSetupConfig } from "../setup/setupConfig.js";
import { fintualSignInAndStore } from "./sessionBrowser.js";

const emailArg = process.argv.slice(2).find((a) => a.startsWith("--email="))?.slice("--email=".length);

async function askCode(signal: AbortSignal): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question("The code Fintual sent you (type it here or in the Chrome window): ", { signal })).trim();
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  const email = emailArg ?? loadSetupConfig()?.fintual?.email;
  if (!email) throw new Error("No Fintual e-mail: run npm run setup (the Fintual step), or pass --email=<the e-mail you sign in with>.");
  const { passwordSent } = await fintualSignInAndStore({ email, askCode: process.stdin.isTTY ? askCode : undefined });
  log(`Fintual session stored in the Keychain${passwordSent ? "" : " (the browser was still signed in)"}`);
  loadRootDotenv();
  if (process.env.FINTUAL_COOKIE?.trim()) {
    log("NOTE: FINTUAL_COOKIE is still set in the root .env and is read before the Keychain: delete that line so the session just stored is the one used.");
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
