import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/** Apply pending migrations as the table owner (`migrator`). */
export async function runMigrations(migratorUrl: string): Promise<void> {
  const client = postgres(migratorUrl, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.end({ timeout: 5 });
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const url = process.env.DATABASE_MIGRATOR_URL;
  if (!url) {
    process.stderr.write("DATABASE_MIGRATOR_URL is required\n");
    process.exit(1);
  }
  runMigrations(url)
    .then(() => process.stdout.write("migrations applied\n"))
    .catch((err: unknown) => {
      process.stderr.write(`migration failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
