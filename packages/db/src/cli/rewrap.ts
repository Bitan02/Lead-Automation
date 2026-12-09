/** CLI: `pnpm keys:rewrap` (needs DATABASE_MIGRATOR_URL, ENCRYPTION_KEYS, ENCRYPTION_ACTIVE_KEY_VERSION). */
import { parseKeyRing } from "@repo/shared/crypto";
import { rewrapAll } from "../rewrap";

const url = process.env.DATABASE_MIGRATOR_URL;
const keys = process.env.ENCRYPTION_KEYS;
if (!url || !keys) {
  process.stderr.write("DATABASE_MIGRATOR_URL and ENCRYPTION_KEYS are required\n");
  process.exit(1);
}
const ring = parseKeyRing(keys, Number(process.env.ENCRYPTION_ACTIVE_KEY_VERSION ?? "1"));
rewrapAll(url, ring)
  .then((c) =>
    process.stdout.write(
      `re-wrapped under key v${ring.activeVersion}: ${c.integrations} integrations, ${c.leadSources} lead sources\n`,
    ),
  )
  .catch((err: unknown) => {
    process.stderr.write(`rewrap failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
