import { keychainAccountOf } from "../keychain.js";
import { loadSetupConfig } from "../setup/setupConfig.js";
import { FINTUAL_KEYCHAIN_SERVICE } from "./session.js";

/** The e-mail Fintual is signed in to with: the one `npm run setup` kept, else the account of the password's Keychain item. */
export function fintualSignInEmail(): string {
  const email = loadSetupConfig()?.fintual?.email ?? keychainAccountOf(FINTUAL_KEYCHAIN_SERVICE);
  if (!email) throw new Error("No Fintual e-mail: run npm run setup (the Fintual step), or pass --email=<the e-mail you sign in with>.");
  return email;
}
