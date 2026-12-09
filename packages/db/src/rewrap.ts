import { rewrapSecret, type KeyRing } from "@repo/shared/crypto";
import { and, eq, isNotNull, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as s from "./schema";

/**
 * Key rotation: re-wraps every stored data key under the active master key. Secrets themselves are
 * not decrypted. Runs as `migrator` (RLS does not apply) and is safe to re-run; rows already on the
 * active version are skipped. Encryption contexts must match the ones used when sealing.
 */
export async function rewrapAll(migratorUrl: string, ring: KeyRing) {
  const client = postgres(migratorUrl, { max: 1, onnotice: () => {} });
  const db = drizzle(client, { schema: s });
  const tables = [
    { table: s.integrations, context: (id: string) => `integration:${id}` },
    { table: s.leadSources, context: (id: string) => `lead_source:${id}` },
  ] as const;
  const counts = { integrations: 0, leadSources: 0 };
  try {
    for (const [i, { table, context }] of tables.entries()) {
      const rows = await db
        .select({
          id: table.id,
          ciphertext: table.secretCiphertext,
          dek: table.dekCiphertext,
          version: table.keyVersion,
        })
        .from(table)
        .where(and(isNotNull(table.secretCiphertext), ne(table.keyVersion, ring.activeVersion)));
      for (const r of rows) {
        if (!r.ciphertext || !r.dek || r.version === null) continue;
        const next = rewrapSecret(
          ring,
          { ciphertext: r.ciphertext, wrappedDek: r.dek, keyVersion: r.version },
          context(r.id),
        );
        // Only update if nobody re-encrypted the row meanwhile.
        await db
          .update(table)
          .set({ dekCiphertext: next.wrappedDek, keyVersion: next.keyVersion })
          .where(and(eq(table.id, r.id), eq(table.keyVersion, r.version)));
        counts[i === 0 ? "integrations" : "leadSources"]++;
      }
    }
    return counts;
  } finally {
    await client.end({ timeout: 5 });
  }
}
