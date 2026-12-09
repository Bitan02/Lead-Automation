import { createServer, type Server } from "node:http";
import type { Queue } from "bullmq";
import { Gauge, Registry, collectDefaultMetrics } from "prom-client";

/** /healthz and Prometheus /metrics (queue depth by state) for the worker process. */
export function startMetricsServer(queues: Queue[], port: number, isHealthy: () => boolean): Server {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  new Gauge({
    name: "queue_jobs",
    help: "Jobs per queue and state",
    labelNames: ["queue", "state"],
    registers: [registry],
    async collect() {
      for (const q of queues) {
        const counts = await q.getJobCounts(
          "waiting",
          "active",
          "delayed",
          "failed",
          "completed",
          "prioritized",
        );
        for (const [state, n] of Object.entries(counts)) this.set({ queue: q.name, state }, n);
      }
    },
  });

  const server = createServer(async (req, res) => {
    if (req.url === "/healthz") {
      const ok = isHealthy();
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: ok ? "ok" : "unhealthy" }));
      return;
    }
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": registry.contentType });
      res.end(await registry.metrics());
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(port);
  return server;
}
