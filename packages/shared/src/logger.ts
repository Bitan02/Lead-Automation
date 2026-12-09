import { pino, type Logger, type LoggerOptions } from "pino";
import { getContext } from "./context";

/**
 * Paths that must never reach logs in clear text. PII fields are masked by `maskPhone`/`maskEmail`
 * where we log them on purpose; everything below is censored outright.
 */
export const REDACT_PATHS = [
  "password",
  "*.password",
  "token",
  "*.token",
  "accessToken",
  "*.accessToken",
  "refreshToken",
  "*.refreshToken",
  "apiKey",
  "*.apiKey",
  "secret",
  "*.secret",
  "authorization",
  "*.authorization",
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-twilio-signature"]',
  'res.headers["set-cookie"]',
  "body",
  "*.body",
  "phone",
  "*.phone",
  "email",
  "*.email",
];

export function createLogger(opts: { name: string; level?: string; pretty?: boolean }): Logger {
  const options: LoggerOptions = {
    name: opts.name,
    level: opts.level ?? "info",
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    mixin: () => ({ ...getContext() }),
    base: { service: opts.name },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (opts.pretty) {
    try {
      return pino({ ...options, transport: { target: "pino-pretty", options: { colorize: true } } });
    } catch {
      // pino-pretty is a dev-only tool; bundled builds can't resolve it. Fall back to JSON logs.
    }
  }
  return pino(options);
}

export function maskPhone(phone: string | null | undefined): string | undefined {
  if (!phone) return undefined;
  return phone.length <= 4 ? "****" : `${"*".repeat(phone.length - 4)}${phone.slice(-4)}`;
}

export function maskEmail(email: string | null | undefined): string | undefined {
  if (!email) return undefined;
  const [user, domain] = email.split("@");
  if (!user || !domain) return "***";
  return `${user[0]}***@${domain}`;
}

export type { Logger };
