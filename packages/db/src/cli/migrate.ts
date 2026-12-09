/** CLI: `pnpm db:migrate` (needs DATABASE_MIGRATOR_URL). */
import { runMigrations } from "../migrate";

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
