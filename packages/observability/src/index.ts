import { context, propagation, trace, SpanStatusCode, type Span } from "@opentelemetry/api";

export interface Observability {
  shutdown(): Promise<void>;
}

/**
 * Starts OpenTelemetry tracing when OTEL_ENABLED=true (exports OTLP over HTTP, e.g. to the Jaeger
 * container: `docker compose --profile observability up -d`). A no-op otherwise, so local dev and
 * tests pay nothing. Call before importing the rest of the app.
 */
export async function startObservability(serviceName: string): Promise<Observability> {
  const enabled = process.env.OTEL_ENABLED === "true" || process.env.OTEL_ENABLED === "1";
  if (!enabled) return { shutdown: async () => {} };

  const [
    { NodeSDK },
    { getNodeAutoInstrumentations },
    { OTLPTraceExporter },
    { resourceFromAttributes },
    { ATTR_SERVICE_NAME },
  ] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/auto-instrumentations-node"),
    import("@opentelemetry/exporter-trace-otlp-http"),
    import("@opentelemetry/resources"),
    import("@opentelemetry/semantic-conventions"),
  ]);
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318";
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName }),
    traceExporter: new OTLPTraceExporter({ url: `${base.replace(/\/$/, "")}/v1/traces` }),
    instrumentations: [
      getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-fs": { enabled: false },
        "@opentelemetry/instrumentation-dns": { enabled: false },
        "@opentelemetry/instrumentation-net": { enabled: false },
      }),
    ],
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
}

/** Trace context to put into a queue job's data, so the worker continues the same trace. */
export function injectTraceContext(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

const tracer = trace.getTracer("lead-automation");

/**
 * Run `fn` in a span that continues the trace from `carrier` (a job's stored context).
 * Records exceptions and marks the span as failed when `fn` throws.
 */
export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean | undefined>,
  fn: (span: Span) => Promise<T>,
  carrier?: Record<string, string>,
): Promise<T> {
  const parent = carrier ? propagation.extract(context.active(), carrier) : context.active();
  return tracer.startActiveSpan(name, { attributes: clean(attributes) }, parent, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function currentTraceId(): string | undefined {
  const id = trace.getActiveSpan()?.spanContext().traceId;
  return id && !/^0+$/.test(id) ? id : undefined;
}

function clean(attrs: Record<string, string | number | boolean | undefined>) {
  return Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== undefined)) as Record<
    string,
    string | number | boolean
  >;
}
