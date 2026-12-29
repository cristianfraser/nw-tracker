// knip: unused files, exports, exported types and dependencies in every workspace
// (`npm run knip`; a gate step and a pre-push step).
import { spawnSync } from "node:child_process";
import type { KnipConfig } from "knip";

// Files git does not track are nobody's push: a scratch file in a shared checkout must not fail
// someone else's pre-push. The gate runs in a clean checkout, where this list is empty.
const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { encoding: "utf8" });
if (untracked.status !== 0) throw new Error(`knip config: git ls-files failed: ${untracked.stderr}`);

const config: KnipConfig = {
  "ignoreExportsUsedInFile": true,
  "workspaces": {
    ".": {
      "entry": [
        "scripts/*.{mjs,ts}"
      ],
      "project": [
        "scripts/**/*.{mjs,ts}"
      ]
    },
    "server": {
      "entry": [
        "scripts/**/*.ts",
        "src/**/*.test.ts",
        "src/test/emptyInstallServer.ts",
        "src/vitest.*.ts"
      ],
      "project": [
        "src/**/*.ts",
        "scripts/**/*.ts"
      ]
    },
    "server/contracts": {
      "entry": [
        "src/**/*.test.ts",
        "scripts/**/*.ts"
      ],
      "project": [
        "src/**/*.ts",
        "scripts/**/*.ts"
      ]
    },
    "client": {
      "entry": [
        "src/**/*.test.{ts,tsx}",
        "scripts/**/*.mjs"
      ],
      "project": [
        "src/**/*.{ts,tsx}"
      ]
    },
    "ingest": {
      "entry": [
        "src/**/main.ts",
        "src/**/*Main.ts",
        "src/documentReplay/stepPreload.ts",
        "src/**/*.test.ts"
      ],
      "project": [
        "src/**/*.ts"
      ]
    }
  },
  "ignoreBinaries": [
    "pdftotext",
    "pdfinfo",
    "qpdf",
    "sips",
    "caffeinate",
    "sqlite3",
    "xz",
    "openssl"
  ],
  "ignoreDependencies": [
    "tsx",
    "typescript-7",
    "playwright-core"
  ],
  "rules": {
    "duplicates": "off"
  }
};

config.ignore = untracked.stdout.split("\n").filter((f) => /\.(ts|tsx|mjs|js)$/.test(f));

export default config;
