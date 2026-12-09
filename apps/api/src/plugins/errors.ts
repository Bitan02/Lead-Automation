import type { FastifyError, FastifyInstance } from "fastify";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const forbidden = (message = "You do not have permission to do this") =>
  new HttpError(403, "forbidden", message);
export const unauthorized = () => new HttpError(401, "unauthorized", "Sign in required");
export const notFound = (what = "Resource") => new HttpError(404, "not_found", `${what} not found`);

/** One error shape for every endpoint: { error: { code, message, details? } }. Internals never leak. */
export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        error: {
          code: "validation_error",
          message: "Request is invalid",
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
        },
      });
    }
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    const status = (err as FastifyError).statusCode ?? 500;
    if (status >= 500) {
      req.log.error({ err }, "request failed");
      return reply.status(500).send({ error: { code: "internal_error", message: "Something went wrong" } });
    }
    return reply
      .status(status)
      .send({ error: { code: (err as FastifyError).code ?? "error", message: err.message } });
  });
  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send({ error: { code: "not_found", message: "Route not found" } }),
  );
}
