import type { FastifyInstance } from "fastify";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF protection for cookie-authenticated routes: state-changing requests must come from the
 * dashboard's own origin (Origin header, or Referer as a fallback). This is the OWASP
 * "verify origin with standard headers" defense; together with SameSite=Lax cookies it blocks
 * cross-site form posts and fetches. Webhook routes (no cookies, signature-verified) are exempt.
 * Better Auth applies its own origin check to /api/auth/*.
 */
export function registerCsrf(
  app: FastifyInstance,
  opts: { allowedOrigins: string[]; exemptPrefixes: string[] },
) {
  const allowed = new Set(opts.allowedOrigins.map((o) => new URL(o).origin));
  app.addHook("onRequest", async (req, reply) => {
    if (SAFE_METHODS.has(req.method)) return;
    if (opts.exemptPrefixes.some((p) => req.url.startsWith(p))) return;
    const origin = req.headers.origin ?? (req.headers.referer ? safeOrigin(req.headers.referer) : undefined);
    if (!origin || !allowed.has(origin)) {
      return reply
        .status(403)
        .send({ error: { code: "csrf_rejected", message: "Cross-site request rejected" } });
    }
  });
}

function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}
