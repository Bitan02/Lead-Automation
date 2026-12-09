import type { Database } from "@repo/db";
import type { Logger } from "@repo/shared/logger";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { TenantGuard } from "../plugins/tenant";

/** What changed, as sent by the database trigger (ids only; clients re-fetch). */
export interface InboxEvent {
  conversationId: string;
  kind: "conversations" | "messages" | "agent_runs" | "handoffs";
}

type Listener = (e: InboxEvent) => void;

/**
 * Fans out the `inbox_events` NOTIFY channel (ADR-0014) to SSE clients of the same tenant. One
 * LISTEN connection per API process, whatever the number of open dashboards.
 */
export class InboxHub {
  private readonly byOrg = new Map<string, Set<Listener>>();
  private unlisten?: () => Promise<void>;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async start() {
    this.unlisten = await this.db.listen("inbox_events", (payload) => {
      try {
        const p = JSON.parse(payload) as { o: string; c: string | null; k: InboxEvent["kind"] };
        if (!p.c) return;
        for (const fn of this.byOrg.get(p.o) ?? []) fn({ conversationId: p.c, kind: p.k });
      } catch (err) {
        this.logger.warn({ err, payload }, "bad inbox event payload");
      }
    });
  }

  subscribe(orgId: string, fn: Listener): () => void {
    let set = this.byOrg.get(orgId);
    if (!set) this.byOrg.set(orgId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.byOrg.delete(orgId);
    };
  }

  /** Open connections, for metrics and tests. */
  get size() {
    let n = 0;
    for (const s of this.byOrg.values()) n += s.size;
    return n;
  }

  async stop() {
    await this.unlisten?.();
  }
}

/** Heartbeat comment so proxies don't close an idle stream. */
const HEARTBEAT_MS = 20_000;
/** Changes to one conversation within this window are sent as one event. */
const COALESCE_MS = 150;

export const eventRoutes =
  (deps: { hub: InboxHub; requireTenant: TenantGuard }): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/v1/events",
      {
        preValidation: deps.requireTenant({ conversation: ["read"] }),
        // One request per connection; rate limits would cut long-lived streams for no benefit.
        config: { rateLimit: false },
        schema: {
          tags: ["conversations"],
          summary:
            "Live inbox updates (Server-Sent Events). Each `change` event names a conversation that changed; re-fetch it.",
        },
      },
      async (req, reply) => {
        const orgId = req.tenant!.orgId;
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          // Tell nginx-style proxies not to buffer.
          "x-accel-buffering": "no",
        });
        res.write("retry: 3000\n\n");

        const pending = new Map<string, Set<string>>();
        let timer: NodeJS.Timeout | undefined;
        const flush = () => {
          timer = undefined;
          for (const [conversationId, kinds] of pending)
            res.write(`event: change\ndata: ${JSON.stringify({ conversationId, kinds: [...kinds] })}\n\n`);
          pending.clear();
        };
        const off = deps.hub.subscribe(orgId, (e) => {
          let kinds = pending.get(e.conversationId);
          if (!kinds) pending.set(e.conversationId, (kinds = new Set()));
          kinds.add(e.kind);
          timer ??= setTimeout(flush, COALESCE_MS);
        });
        const beat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
        req.raw.on("close", () => {
          off();
          clearInterval(beat);
          if (timer) clearTimeout(timer);
        });
      },
    );
  };
