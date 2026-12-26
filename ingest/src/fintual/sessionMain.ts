/**
 * Sign in to Fintual and keep its session in the Keychain, where the wallet and catalog reads
 * and the server's Fintual poll take it from (`session.ts`, `sessionBrowser.ts`).
 *
 *   npm run fetch:fintual-session -w nw-tracker-ingest                    # the e-mail npm run setup kept
 *   npm run fetch:fintual-session -w nw-tracker-ingest -- --email=me@example.com
 *
 * The password is the Keychain's (`nw-tracker-fintual`, account = the e-mail; `npm run setup` stores
 * it). A one-time code is read from the mail, never asked for. Run at a terminal, a Chrome window shows
 * the sign-in, and an earlier failure does not stop it (`signInGate.ts`). The reads renew the session,
 * and sign in again by themselves once it has ended (`gql.ts`): this is for the first sign-in, and for
 * after they gave up.
 */
import { log } from "../log.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { fintualSignInAndStore } from "./sessionBrowser.js";
import { fintualSignInEmail } from "./signInEmail.js";

const emailArg = process.argv.slice(2).find((a) => a.startsWith("--email="))?.slice("--email=".length);

async function main(): Promise<number> {
  const { passwordSent } = await fintualSignInAndStore({ email: emailArg ?? fintualSignInEmail(), attended: process.stdin.isTTY === true });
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
