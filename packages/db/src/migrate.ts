import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/** Apply pending migrations as the table owner (`migrator`). `folder` overrides where the SQL files are (bundled builds). */
export async function runMigrations(migratorUrl: string, folder = MIGRATIONS_FOLDER): Promise<void> {
  const client = postgres(migratorUrl, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(client), { migrationsFolder: folder });
  } finally {
    await client.end({ timeout: 5 });
  }
}
