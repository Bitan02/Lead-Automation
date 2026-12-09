/**
 * Single-process deployment (ADR-0016): the API and the worker in one Node process, for free
 * hosts that give one always-on service. Optionally applies migrations and seeds the demo tenant
 * at boot, so a deploy needs no separate release step.
 */
import { startObservability } from "@repo/observability";

const otel = await startObservability(process.env.OTEL_SERVICE_NAME ?? "lead-automation");

const flag = (name: string) => process.env[name] === "true" || process.env[name] === "1";

if (flag("RUN_MIGRATIONS")) {
  const { runMigrations } = await import("@repo/db/migrate");
  const url = process.env.DATABASE_MIGRATOR_URL;
  if (!url) throw new Error("RUN_MIGRATIONS=true needs DATABASE_MIGRATOR_URL");
  await runMigrations(url, process.env.MIGRATIONS_DIR || undefined);
  process.stdout.write("migrations applied\n");
}

if (flag("SEED_DEMO_TENANT")) {
  // Public demos only. Never with the default password in production.
  const password = process.env.SEED_OWNER_PASSWORD;
  if (!password || password.length < 12)
    throw new Error("SEED_DEMO_TENANT=true needs SEED_OWNER_PASSWORD (12+ chars)");
  const { seed } = await import("@repo/db/seed");
  const url = process.env.DATABASE_MIGRATOR_URL;
  if (!url) throw new Error("SEED_DEMO_TENANT=true needs DATABASE_MIGRATOR_URL");
  await seed(url, { ownerPassword: password });
}

const [{ startApi }, { startWorker }] = await Promise.all([import("@repo/api"), import("@repo/worker")]);
const worker = await startWorker();
const api = await startApi();

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    api.app.log.info({ signal }, "shutting down");
    // Stop taking requests first, then let in-flight jobs finish.
    void api
      .stop()
      .then(() => worker.stop())
      .then(() => otel.shutdown())
      .finally(() => process.exit(0));
  });
}
