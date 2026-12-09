import { startObservability } from "@repo/observability";

const otel = await startObservability("worker");
const { startWorker } = await import("./index");

const { logger, stop } = await startWorker();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    logger.info({ signal }, "shutting down");
    void stop()
      .then(() => otel.shutdown())
      .finally(() => process.exit(0));
  });
}
