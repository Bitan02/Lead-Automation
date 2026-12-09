import { decryptSecret, generateKey, parseKeyRing } from "@repo/shared/crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { rewrapAll } from "../rewrap";
import * as s from "../schema";
import { seed } from "../seed";
import { startTestDatabase, type TestDatabase } from "../testing";

let tdb: TestDatabase;
beforeAll(async () => {
  tdb = await startTestDatabase();
}, 180_000);
afterAll(async () => tdb?.stop());

it("key rotation re-wraps stored secrets so the old key can be removed", async () => {
  const k1 = generateKey();
  const k2 = generateKey();
  const v1 = parseKeyRing(`1:${k1}`, 1);
  await seed(tdb.migratorUrl, { webhookSecret: { secret: "s3cret", keyRing: v1 } });

  const both = parseKeyRing(`1:${k1},2:${k2}`, 2);
  expect(await rewrapAll(tdb.migratorUrl, both)).toEqual({ integrations: 0, leadSources: 1 });
  expect(await rewrapAll(tdb.migratorUrl, both)).toEqual({ integrations: 0, leadSources: 0 }); // idempotent

  const client = postgres(tdb.migratorUrl, { max: 1 });
  try {
    const db = drizzle(client, { schema: s });
    const [row] = await db.select().from(s.leadSources).where(eq(s.leadSources.kind, "webhook"));
    expect(row!.keyVersion).toBe(2);
    const onlyNew = parseKeyRing(`2:${k2}`, 2);
    const plain = decryptSecret(
      onlyNew,
      { ciphertext: row!.secretCiphertext!, wrappedDek: row!.dekCiphertext!, keyVersion: row!.keyVersion! },
      `lead_source:${row!.id}`,
    );
    expect(plain).toBe("s3cret");
  } finally {
    await client.end();
  }
});
