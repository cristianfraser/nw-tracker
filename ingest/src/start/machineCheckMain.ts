/**
 * `npm run check:machine` (repo root): what this Mac lacks of what the app needs, each with the command that fixes
 * it, and exit 1; exit 0 when nothing is missing. Chrome counts only once the setup switched on a source that needs
 * it. `scripts/install.sh` ends with it: `npm start -- --check` also asks for the setup and the ports.
 */
import { resolveRepoRoot } from "../paths.js";
import { loadSetupConfig } from "../setup/setupConfig.js";
import { readMachineFacts } from "./machineFacts.js";
import { prerequisiteProblems } from "./startPlan.js";

const problems = process.platform === "darwin" ? prerequisiteProblems(readMachineFacts(resolveRepoRoot()), loadSetupConfig()) : ["nw-tracker runs on a Mac only: the passwords are in the macOS Keychain."];
for (const problem of problems) process.stdout.write(`${problem}\n`);
if (problems.length > 0) process.exitCode = 1;
