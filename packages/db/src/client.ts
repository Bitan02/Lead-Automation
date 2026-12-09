import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Schema = typeof schema;
export type Db = PostgresJsDatabase<Schema>;
/** A transaction scoped to one tenant. The only handle tenant code ever receives. */
export type TenantTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type SystemTx = TenantTx & { readonly __system: true };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DatabaseOptions {
  /** app_user connection (row-level security applies). */
  url: string;
  /** app_system connection (cross-tenant work). */
  systemUrl: string;
  max?: number;
}

export interface Database {
  /**
   * Run `fn` in a transaction where Postgres row-level security limits every query to `orgId`.
   * `set_config(..., true)` is transaction-local, so the setting can never leak to another request
   * through the connection pool.
   */
  withTenant<T>(orgId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T>;
  /** Cross-tenant work. Use only for scans that then call withTenant() per row. */
  withSystem<T>(fn: (tx: SystemTx) => Promise<T>): Promise<T>;
  /** Drizzle instance on the system connection, for Better Auth's adapter only. */
  authDb: Db;
  ping(): Promise<void>;
  /**
   * LISTEN on a channel (system connection; reconnects automatically). Returns an unlisten
   * function. NOTIFY payloads are hints only: listeners must re-read state from tables.
   */
  listen(channel: string, onNotify: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export function createDatabase(opts: DatabaseOptions): Database {
  const appSql = postgres(opts.url, { max: opts.max ?? 10, prepare: false });
  const systemSql = postgres(opts.systemUrl, {
    max: Math.max(2, Math.floor((opts.max ?? 10) / 2)),
    prepare: false,
  });
  const appDb = drizzle(appSql, { schema });
  const systemDb = drizzle(systemSql, { schema });

  return {
    async withTenant(orgId, fn) {
      if (!UUID_RE.test(orgId)) throw new Error("withTenant: organization id must be a UUID");
      return appDb.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
        return fn(tx);
      });
    },
    async withSystem(fn) {
      return systemDb.transaction(async (tx) => fn(tx as SystemTx));
    },
    authDb: systemDb,
    async ping() {
      await appSql`select 1`;
    },
    async listen(channel, onNotify) {
      const sub = await systemSql.listen(channel, (payload) => onNotify(payload));
      return () => sub.unlisten();
    },
    async close() {
      await Promise.all([appSql.end({ timeout: 5 }), systemSql.end({ timeout: 5 })]);
    },
  };
}

export interface PgErrorInfo {
  /** SQLSTATE, e.g. 23505 unique_violation, 23P01 exclusion_violation, 42501 insufficient_privilege. */
  code: string;
  message: string;
  constraint?: string;
}

export const PG = {
  UNIQUE_VIOLATION: "23505",
  EXCLUSION_VIOLATION: "23P01",
  INSUFFICIENT_PRIVILEGE: "42501",
} as const;

/** Unwraps Drizzle's "Failed query" error to the underlying Postgres error, if there is one. */
export function getPgError(err: unknown): PgErrorInfo | undefined {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur; i++) {
    if (
      typeof cur === "object" &&
      cur !== null &&
      "code" in cur &&
      typeof (cur as { code: unknown }).code === "string"
    ) {
      const e = cur as { code: string; message?: string; constraint_name?: string };
      if (/^[0-9A-Z]{5}$/.test(e.code)) {
        return { code: e.code, message: e.message ?? "", constraint: e.constraint_name };
      }
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}
