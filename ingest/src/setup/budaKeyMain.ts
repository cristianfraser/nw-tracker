/**
 * `npm run setup:buda` (repo root): asks for Buda's API key and its secret, hidden, stores them where the setup does and
 * switches the source on, touching no other setting (`runBudaKeySetup`). Takes no argument: a key typed as one would stay
 * in the shell's history. Exits 1 where it cannot run, 130 when the person closes it half-way, with nothing stored.
 */
import { BUDA_KEY_COMMAND } from "../buda/keychainItems.js";
import { KeychainLockedError, keychainStore } from "../keychain.js";
import { processTerminal, TerminalClosedError } from "./terminal.js";
import { runBudaKeySetup } from "./wizard.js";

if (process.argv.length > 2) {
  console.error(`${BUDA_KEY_COMMAND} takes no arguments: it asks for the key and the secret. If you typed one of them just now, delete that key at Buda and create another.`);
  process.exit(1);
}
const terminal = processTerminal(BUDA_KEY_COMMAND);
try {
  if ((await runBudaKeySetup({ terminal, keychain: keychainStore(), platform: process.platform })) !== "done") process.exitCode = 1;
} catch (err) {
  if (!(err instanceof TerminalClosedError || err instanceof KeychainLockedError)) throw err;
  terminal.say();
  if (err instanceof KeychainLockedError) {
    terminal.say(err.message);
    process.exitCode = 1;
  } else {
    terminal.say("Stopped: nothing was stored.");
    process.exitCode = 130;
  }
} finally {
  terminal.close();
}
