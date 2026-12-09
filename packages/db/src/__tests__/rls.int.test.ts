import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { is, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, getPgError, type Database } from "../client";
import * as schema from "../schema";
import { startTestDatabase, type TestDatabase } from "../testing";
import { createFullTenant } from "./fixtures";

/** Every table that carries organization_id, discovered from the schema (new tables are covered automatically). */
const tenantTables = (Object.values(schema) as unknown[])
  .filter((v): v is PgTable => is(v, PgTable))
  .map((t) => getTableConfig(t))
  .filter((c) => c.columns.some((col) => col.name === "organization_id"))
  .map((c) => c.name);

/** Await a promise that must fail with a Postgres error; returns that error's message. */
async function pgFailure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const pg = getPgError(err);
    if (!pg) throw err;
    return `${pg.code} ${pg.constraint ?? ""} ${pg.message}`;
  }
  throw new Error("expected the query to fail");
}

let tdb: TestDatabase;
let db: Database;
let A: Awaited<ReturnType<typeof createFullTenant>>;
let B: Awaited<ReturnType<typeof createFullTenant>>;

beforeAll(async () => {
  tdb = await startTestDatabase();
  A = await createFullTenant(tdb.migratorUrl, "tenant-a", "+15125550100");
  B = await createFullTenant(tdb.migratorUrl, "tenant-b", "+15125550200");
  db = createDatabase({ url: tdb.appUrl, systemUrl: tdb.systemUrl, max: 1 });
}, 180_000);

afterAll(async () => {
  await db?.close();
  await tdb?.stop();
});

describe("schema guard", () => {
  it("found the tenant tables", () => {
    expect(tenantTables.length).toBeGreaterThanOrEqual(25);
  });

  it("every public table has RLS enabled and a policy for app_user and app_system", async () => {
    const rows = await db.withSystem((tx) =>
      tx.execute<{ table: string; rls: boolean; roles: string[] | null }>(sql`
        select c.relname as table, c.relrowsecurity as rls,
               (select array_agg(distinct r) from pg_policies p, unnest(p.roles) r
                 where p.schemaname = 'public' and p.tablename = c.relname) as roles
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'`),
    );
    const problems = rows
      .filter(
        (r) =>
          !r.rls ||
          !r.roles?.includes("app_system") ||
          (!["sessions", "accounts", "verifications"].includes(r.table) && !r.roles?.includes("app_user")),
      )
      .map((r) => r.table);
    expect(problems).toEqual([]);
  });
});

describe("tenant isolation (app_user)", () => {
  it("the fixture put tenant B rows in every tenant table", async () => {
    const empty: string[] = [];
    for (const table of tenantTables) {
      const [row] = await db.withSystem((tx) =>
        tx.execute<{ n: number }>(
          sql`select count(*)::int as n from ${sql.identifier(table)} where organization_id = ${B.orgId}`,
        ),
      );
      if (!row || row.n === 0) empty.push(table);
    }
    expect(empty).toEqual([]);
  });

  it.each(tenantTables)("%s: tenant A cannot see tenant B rows", async (table) => {
    const [row] = await db.withTenant(A.orgId, (tx) =>
      tx.execute<{ mine: number; other: number }>(sql`
        select count(*) filter (where organization_id = ${A.orgId})::int as mine,
               count(*) filter (where organization_id <> ${A.orgId} or organization_id is null)::int as other
        from ${sql.identifier(table)}`),
    );
    expect(row!.other).toBe(0);
    expect(row!.mine).toBeGreaterThan(0);
  });

  it("organizations: only the current tenant's row is visible", async () => {
    const rows = await db.withTenant(A.orgId, (tx) => tx.select().from(schema.organizations));
    expect(rows.map((r) => r.id)).toEqual([A.orgId]);
  });

  it("users: only members of the current tenant are visible", async () => {
    const rows = await db.withTenant(A.orgId, (tx) => tx.select({ id: schema.users.id }).from(schema.users));
    expect(rows.map((r) => r.id)).toEqual([A.ownerId]);
  });

  it("looking up a B row by id from A returns nothing", async () => {
    const rows = await db.withTenant(A.orgId, (tx) =>
      tx
        .select()
        .from(schema.leads)
        .where(sql`${schema.leads.id} = ${B.leadId}`),
    );
    expect(rows).toEqual([]);
  });

  it("A cannot insert a row into B", async () => {
    expect(
      await pgFailure(
        db.withTenant(A.orgId, (tx) =>
          tx.insert(schema.leads).values({ organizationId: B.orgId, name: "sneaky" }),
        ),
      ),
    ).toMatch(/row-level security/);
  });

  it("A cannot move its row into B, nor update or delete B rows", async () => {
    expect(
      await pgFailure(
        db.withTenant(A.orgId, (tx) =>
          tx
            .update(schema.leads)
            .set({ organizationId: B.orgId })
            .where(sql`${schema.leads.id} = ${A.leadId}`),
        ),
      ),
    ).toMatch(/row-level security/);

    const updated = await db.withTenant(A.orgId, (tx) =>
      tx
        .update(schema.leads)
        .set({ name: "hacked" })
        .where(sql`${schema.leads.id} = ${B.leadId}`)
        .returning(),
    );
    const deleted = await db.withTenant(A.orgId, (tx) =>
      tx
        .delete(schema.leads)
        .where(sql`${schema.leads.id} = ${B.leadId}`)
        .returning(),
    );
    expect(updated).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it("without a tenant context, app_user sees no rows at all", async () => {
    const raw = postgres(tdb.appUrl, { max: 1 });
    try {
      const [row] = await raw`select count(*)::int as n from leads`;
      expect(row!.n).toBe(0);
    } finally {
      await raw.end();
    }
  });

  it("the tenant setting does not leak to the next transaction on the same pooled connection", async () => {
    // max: 1, so both transactions use the same connection.
    await db.withTenant(A.orgId, async (tx) => tx.select().from(schema.leads));
    const [row] = await db.withSystem(async () => [{ ok: true }]);
    expect(row!.ok).toBe(true);
    const leaked = await db.withTenant(B.orgId, (tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int as n from leads where organization_id = ${A.orgId}`),
    );
    expect(leaked[0]!.n).toBe(0);
    const raw = postgres(tdb.appUrl, { max: 1 });
    try {
      const [s] = await raw`select current_setting('app.org_id', true) as v`;
      expect(s!.v ?? "").toBe("");
    } finally {
      await raw.end();
    }
  });

  it("rejects a non-UUID tenant id before touching the database", async () => {
    await expect(db.withTenant("x' or 1=1 --", async () => 1)).rejects.toThrow(/UUID/);
  });
});

describe("least privilege", () => {
  it("app_user cannot read sessions or accounts", async () => {
    expect(await pgFailure(db.withTenant(A.orgId, (tx) => tx.select().from(schema.accounts)))).toMatch(
      /permission denied/,
    );
    expect(await pgFailure(db.withTenant(A.orgId, (tx) => tx.select().from(schema.sessions)))).toMatch(
      /permission denied/,
    );
  });

  it("the audit log is append-only for app_user", async () => {
    await db.withTenant(A.orgId, (tx) =>
      tx
        .insert(schema.auditLog)
        .values({ organizationId: A.orgId, action: "lead.viewed", targetType: "lead" }),
    );
    expect(
      await pgFailure(db.withTenant(A.orgId, (tx) => tx.update(schema.auditLog).set({ action: "x" }))),
    ).toMatch(/permission denied/);
    expect(await pgFailure(db.withTenant(A.orgId, (tx) => tx.delete(schema.auditLog)))).toMatch(
      /permission denied/,
    );
  });
});

describe("booking safety", () => {
  it("two active appointments on the same calendar cannot overlap", async () => {
    const insert = (key: string, startIso: string) =>
      db.withTenant(A.orgId, (tx) =>
        tx.insert(schema.appointments).values({
          organizationId: A.orgId,
          leadId: A.leadId,
          bookingRuleId: A.bookingRuleId,
          calendarKey: "mock:overlap",
          startsAt: new Date(startIso),
          endsAt: new Date(new Date(startIso).getTime() + 30 * 60_000),
          leadTimezone: "America/Chicago",
          idempotencyKey: key,
        }),
      );
    await insert("o1", "2030-02-01T15:00:00Z");
    expect(await pgFailure(insert("o2", "2030-02-01T15:15:00Z"))).toMatch(/appointments_no_overlap/);
    // Back-to-back is fine ([) ranges).
    await insert("o3", "2030-02-01T15:30:00Z");
  });

  it("the same idempotency key cannot create a second booking", async () => {
    const values = {
      organizationId: A.orgId,
      leadId: A.leadId,
      bookingRuleId: A.bookingRuleId,
      calendarKey: "mock:idem",
      startsAt: new Date("2030-03-01T15:00:00Z"),
      endsAt: new Date("2030-03-01T15:30:00Z"),
      leadTimezone: "America/Chicago",
      idempotencyKey: "same-key",
    };
    await db.withTenant(A.orgId, (tx) => tx.insert(schema.appointments).values(values));
    expect(
      await pgFailure(
        db.withTenant(A.orgId, (tx) =>
          tx.insert(schema.appointments).values({ ...values, calendarKey: "mock:idem2" }),
        ),
      ),
    ).toMatch(/appointments_idempotency_uq/);
  });
});
