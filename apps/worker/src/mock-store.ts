import { and, eq, schema as s, type Database } from "@repo/db";
import type { MockSentRecord, MockStore } from "@repo/integrations";

/** Mock provider outbox in Postgres, so the simulator, e2e tests and the API can all see it. */
export class PgMockStore implements MockStore {
  constructor(private readonly db: Database) {}

  async record(r: MockSentRecord) {
    await this.db.withTenant(r.organizationId, (tx) => tx.insert(s.mockMessages).values(r));
  }

  async findByIdempotencyKey(organizationId: string, key: string) {
    const [row] = await this.db.withTenant(organizationId, (tx) =>
      tx
        .select()
        .from(s.mockMessages)
        .where(and(eq(s.mockMessages.organizationId, organizationId), eq(s.mockMessages.idempotencyKey, key)))
        .limit(1),
    );
    return row ? { ...row, subject: row.subject ?? undefined } : null;
  }
}
