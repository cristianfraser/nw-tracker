import { defineConfig } from "vitest/config";

/** Pure rules only: no database, no server setup (the setup file pins fast-check's seed). */
export default defineConfig({
  test: { environment: "node", include: ["src/**/*.test.ts"], setupFiles: ["src/testSetup/fastCheck.ts"] },
});
