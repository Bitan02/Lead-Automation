import { eq, schema as s, sql, type Database } from "@repo/db";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { TenantGuard } from "../plugins/tenant";

const Analytics = z.object({
  from: z.date(),
  to: z.date(),
  timezone: z.string(),
  leads: z.number().int(),
  /** Seconds from a lead's first message to the first reply, for conversations started in range. */
  firstResponse: z.object({
    answered: z.number().int(),
    medianSeconds: z.number().nullable(),
    p90Seconds: z.number().nullable(),
    within60sPct: z.number().nullable(),
  }),
  funnel: z.object({
    leads: z.number().int(),
    replied: z.number().int(),
    qualified: z.number().int(),
    booked: z.number().int(),
  }),
  handoffs: z.array(z.object({ reason: z.string(), count: z.number().int() })),
  ai: z.object({
    runs: z.number().int(),
    costUsd: z.number(),
    monthSpentUsd: z.number(),
    monthBudgetUsd: z.number(),
  }),
  daily: z.array(z.object({ day: z.string(), leads: z.number().int(), booked: z.number().int() })),
  bySource: z.array(z.object({ source: z.string(), leads: z.number().int() })),
});

type Row = Record<string, unknown>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const int = (v: unknown) => Number(v ?? 0);

/**
 * Dashboard numbers for the last `days` days, computed from the operational tables (fine at the
 * volumes of a small business; a rollup table would replace this if a tenant grows large).
 * Test-chat leads are excluded everywhere.
 */
export const analyticsRoutes =
  (deps: { db: Database; requireTenant: TenantGuard }): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/v1/analytics",
      {
        preValidation: deps.requireTenant({ lead: ["read"] }),
        schema: {
          tags: ["analytics"],
          summary: "Speed to lead, funnel, handoffs and AI cost for the last N days",
          querystring: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
          response: { 200: Analytics },
        },
      },
      async (req) => {
        const orgId = req.tenant!.orgId;
        const to = new Date();
        const from = new Date(to.getTime() - req.query.days * 86_400_000);
        const f = from.toISOString();
        const t = to.toISOString();
        return deps.db.withTenant(orgId, async (tx) => {
          const [org] = await tx.select().from(s.organizations).where(eq(s.organizations.id, orgId));
          const tz = org!.timezone;
          const q = async (query: ReturnType<typeof sql>) => (await tx.execute(query)) as unknown as Row[];

          // Leads created in range (not test leads).
          const inRange = sql`select id, source_id, stage, created_at from leads
            where not is_sandbox and created_at >= ${f}::timestamptz and created_at < ${t}::timestamptz`;

          const [resp] = await q(sql`
            with firsts as (
              select c.id,
                (select min(m.created_at) from messages m where m.conversation_id = c.id and m.direction = 'in') as first_in,
                (select min(m.created_at) from messages m where m.conversation_id = c.id and m.direction = 'out'
                   and m.author in ('ai', 'human')) as first_out
              from conversations c join (${inRange}) l on l.id = c.lead_id
            ), d as (
              select extract(epoch from first_out - first_in) as secs from firsts
              where first_in is not null and first_out is not null and first_out >= first_in
            )
            select count(*) as answered,
              percentile_cont(0.5) within group (order by secs) as median,
              percentile_cont(0.9) within group (order by secs) as p90,
              avg(case when secs <= 60 then 1.0 else 0.0 end) * 100 as within60
            from d`);

          const [funnel] = await q(sql`
            with l as (${inRange})
            select
              (select count(*) from l) as leads,
              (select count(distinct l.id) from l join conversations c on c.lead_id = l.id
                 where exists (select 1 from messages o where o.conversation_id = c.id and o.direction = 'out'
                   and exists (select 1 from messages i where i.conversation_id = c.id and i.direction = 'in'
                     and i.created_at > o.created_at))) as replied,
              (select count(distinct l.id) from l left join conversations c on c.lead_id = l.id
                 where l.stage in ('QUALIFIED', 'BOOKING', 'BOOKED')
                   or exists (select 1 from agent_runs r where r.conversation_id = c.id
                     and r.state_after in ('QUALIFIED', 'BOOKING', 'BOOKED'))) as qualified,
              (select count(distinct a.lead_id) from appointments a join l on l.id = a.lead_id
                 where a.status in ('confirmed', 'completed', 'no_show', 'rescheduled')) as booked`);

          const handoffs = await q(sql`
            select h.reason, count(*) as count from handoffs h
            join conversations c on c.id = h.conversation_id join leads l on l.id = c.lead_id
            where not l.is_sandbox and h.created_at >= ${f}::timestamptz and h.created_at < ${t}::timestamptz
            group by h.reason order by count desc`);

          const [ai] = await q(sql`
            select count(*) as runs, coalesce(sum(cost_micros), 0) as cost from agent_runs
            where created_at >= ${f}::timestamptz and created_at < ${t}::timestamptz`);
          const period = to.toISOString().slice(0, 7);
          const [ledger] = await tx
            .select()
            .from(s.usageLedger)
            .where(eq(s.usageLedger.period, period))
            .limit(1);

          const daily = await q(sql`
            with days as (
              select generate_series(
                date_trunc('day', ${f}::timestamptz at time zone ${tz}),
                date_trunc('day', ${t}::timestamptz at time zone ${tz}),
                interval '1 day') as day
            )
            select to_char(days.day, 'YYYY-MM-DD') as day,
              (select count(*) from leads l where not l.is_sandbox
                 and date_trunc('day', l.created_at at time zone ${tz}) = days.day) as leads,
              (select count(*) from appointments a join leads l on l.id = a.lead_id where not l.is_sandbox
                 and a.status in ('confirmed', 'completed', 'no_show', 'rescheduled')
                 and date_trunc('day', a.created_at at time zone ${tz}) = days.day) as booked
            from days order by days.day`);

          const bySource = await q(sql`
            select coalesce(src.name, 'Direct message') as source, count(*) as leads
            from (${inRange}) l left join lead_sources src on src.id = l.source_id
            group by 1 order by 2 desc`);

          return {
            from,
            to,
            timezone: tz,
            leads: int(funnel?.leads),
            firstResponse: {
              answered: int(resp?.answered),
              medianSeconds: num(resp?.median),
              p90Seconds: num(resp?.p90),
              within60sPct: num(resp?.within60),
            },
            funnel: {
              leads: int(funnel?.leads),
              replied: int(funnel?.replied),
              qualified: int(funnel?.qualified),
              booked: int(funnel?.booked),
            },
            handoffs: handoffs.map((h) => ({ reason: String(h.reason), count: int(h.count) })),
            ai: {
              runs: int(ai?.runs),
              costUsd: int(ai?.cost) / 1_000_000,
              monthSpentUsd: (ledger?.llmCostMicros ?? 0) / 1_000_000,
              monthBudgetUsd: org!.monthlyLlmBudgetCents / 100,
            },
            daily: daily.map((d) => ({ day: String(d.day), leads: int(d.leads), booked: int(d.booked) })),
            bySource: bySource.map((r) => ({ source: String(r.source), leads: int(r.leads) })),
          };
        });
      },
    );
  };
