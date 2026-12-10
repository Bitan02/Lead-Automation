/** CLI: `pnpm db:seed:demo` (needs DATABASE_MIGRATOR_URL). Adds ~30 days of sample history to Acme Realty. */
import { seedDemoHistory } from "../demo-history";

const url = process.env.DATABASE_MIGRATOR_URL;
if (!url) {
  process.stderr.write("DATABASE_MIGRATOR_URL is required\n");
  process.exit(1);
}
seedDemoHistory(url)
  .then(({ created, skipped }) =>
    process.stdout.write(
      skipped
        ? "sample history already present; nothing to do\n"
        : `added ${created} sample leads to Acme Realty\n`,
    ),
  )
  .catch((err: unknown) => {
    process.stderr.write(`demo seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
