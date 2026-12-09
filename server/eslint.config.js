import tseslint from "typescript-eslint";

// Small and type-aware (docs/verification-layers-plan.md W2.3): the classes the compiler and the
// fail-fast rules cannot catch. A floating promise's rejection has no handler: it kills the process.
export default tseslint.config(
  { ignores: ["dist", "data", "node_modules", ".stryker-tmp", "contracts", "**/*.js", "**/*.mjs"] },
  {
    files: ["src/**/*.ts", "scripts/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      // A switch with a `default` has said what the other members do.
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
      // `_`-prefixed = intentionally unused (destructuring placeholders, unused handler args).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  }
);
