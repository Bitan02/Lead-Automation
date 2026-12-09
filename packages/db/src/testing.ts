/**
 * Test helpers: a throwaway Postgres 18 in Docker (Testcontainers) with the same roles and
 * migrations as production. Used by integration tests in every package.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { runMigrations } from "./migrate";
export { seed, type SeedOptions } from "./seed";
import * as schema from "./schema";

export interface TestDatabase {
  container: StartedPostgreSqlContainer;
  appUrl: string;
  systemUrl: string;
  migratorUrl: string;
  stop(): Promise<void>;
}

const ROLES_SQL = fileURLToPath(new URL("../sql/00-roles.sql", import.meta.url));

export async function startTestDatabase(): Promise<TestDatabase> {
  const container = await new PostgreSqlContainer("postgres:18-alpine")
    .withDatabase("leads")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();

  const host = container.getHost();
  const port = container.getPort();
  const url = (user: string, pass: string) => `postgres://${user}:${pass}@${host}:${port}/leads`;

  const admin = postgres(url("postgres", "postgres"), { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(readFileSync(ROLES_SQL, "utf8"));
    await admin.unsafe(`ALTER DATABASE leads OWNER TO migrator`);
    await admin.unsafe(`GRANT CONNECT ON DATABASE leads TO app_user, app_system`);
    await admin.unsafe(`GRANT ALL ON SCHEMA public TO migrator`);
  } finally {
    await admin.end();
  }

  const migratorUrl = url("migrator", "migrator");
  await runMigrations(migratorUrl);

  return {
    container,
    appUrl: url("app_user", "app_user"),
    systemUrl: url("app_system", "app_system"),
    migratorUrl,
    stop: async () => {
      await container.stop();
    },
  };
}

/** Run `fn` as the table owner (RLS does not apply). Tests only: for arranging fixtures. */
export async function withMigrator<T>(
  migratorUrl: string,
  fn: (db: import("drizzle-orm/postgres-js").PostgresJsDatabase<typeof schema>) => Promise<T>,
): Promise<T> {
  const client = postgres(migratorUrl, { max: 1, onnotice: () => {} });
  try {
    return await fn(drizzle(client, { schema }));
  } finally {
    await client.end();
  }
}
