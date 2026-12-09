import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_MIGRATOR_URL ?? "postgres://migrator:migrator@localhost:55432/leads",
  },
  strict: true,
  verbose: true,
});
