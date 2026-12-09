import { startObservability } from "@repo/observability";

// Tracing must start before other modules load so auto-instrumentation can patch them.
const otel = await startObservability("api");
const { startApi } = await import("./index");

const { app, stop } = await startApi();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, "shutting down");
    void stop()
      .then(() => otel.shutdown())
      .finally(() => process.exit(0));
  });
}
