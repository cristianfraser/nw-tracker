/**
 * `npm run setup` (repo root): the first-time setup wizard in this terminal (`wizard.ts`).
 * Exits 1 where it cannot run (not a Mac, or a tool is missing), 130 when the person closes it half-way: what was
 * answered until then is saved, and running it again goes on from there.
 */
import { fintualSignInAndStore } from "../fintual/sessionBrowser.js";
import { KeychainLockedError, keychainStore } from "../keychain.js";
import { buildLiderReader } from "../lider/readerEnv.js";
import { resolveRepoRoot } from "../paths.js";
import { readMachineFacts } from "../start/machineFacts.js";
import { prerequisiteProblems } from "../start/startPlan.js";
import { checkMailInbox } from "./mailCheck.js";
import { processTerminal, TerminalClosedError } from "./terminal.js";
import { runSetupWizard } from "./wizard.js";

const terminal = processTerminal();
try {
  const keychain = keychainStore();
  const outcome = await runSetupWizard({
    terminal,
    keychain,
    checks: { mail: checkMailInbox },
    fintualSignIn: async (email) => void (await fintualSignInAndStore({ email, attended: true, keychain })),
    installLiderReader: () => buildLiderReader({ say: (line) => terminal.say(line) }),
    prerequisites: (setup) => prerequisiteProblems(readMachineFacts(resolveRepoRoot()), setup),
    platform: process.platform,
  });
  if (outcome !== "done") process.exitCode = 1;
} catch (err) {
  if (!(err instanceof TerminalClosedError || err instanceof KeychainLockedError)) throw err;
  terminal.say();
  if (err instanceof KeychainLockedError) {
    terminal.say(err.message);
    process.exitCode = 1;
  } else {
    terminal.say("Setup stopped. What you answered so far is saved: run npm run setup again to go on.");
    process.exitCode = 130;
  }
} finally {
  terminal.close();
}
