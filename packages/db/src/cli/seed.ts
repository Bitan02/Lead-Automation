/** CLI: `pnpm db:seed` (needs DATABASE_MIGRATOR_URL). Seeds the local demo tenant. */
import { parseKeyRing } from "@repo/shared/crypto";
import { seed } from "../seed";

const url = process.env.DATABASE_MIGRATOR_URL;
if (!url) {
  process.stderr.write("DATABASE_MIGRATOR_URL is required\n");
  process.exit(1);
}
const keys = process.env.ENCRYPTION_KEYS;
const active = Number(process.env.ENCRYPTION_ACTIVE_KEY_VERSION ?? "1");
seed(url, {
  ownerPassword: process.env.SEED_OWNER_PASSWORD || undefined,
  // Demo Zapier source secret, so the signed lead webhook can be tried locally (see RUNBOOK).
  webhookSecret: keys
    ? { secret: "acme-zapier-demo-secret", keyRing: parseKeyRing(keys, active) }
    : undefined,
})
  .then(({ orgId }) => process.stdout.write(`seeded Acme Realty (${orgId})\n`))
  .catch((err: unknown) => {
    process.stderr.write(`seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
