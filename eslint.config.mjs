import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/.next/**",
      "**/node_modules/**",
      "**/drizzle/**",
      "**/*.config.*",
      "**/next-env.d.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-console": "error",
    },
  },
  {
    // Tenant isolation: only packages/db may touch the raw database client.
    files: ["apps/**/*.ts", "apps/**/*.tsx", "packages/!(db)/**/*.ts", "tools/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "postgres",
              message: "Use withTenant()/withSystem() from @repo/db instead of a raw client.",
            },
            { name: "drizzle-orm/postgres-js", message: "Use withTenant()/withSystem() from @repo/db." },
          ],
          patterns: [{ group: ["@repo/db/src/*"], message: "Import from @repo/db, not its internals." }],
        },
      ],
    },
  },
);
