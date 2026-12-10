/**
 * Sample history for the demo tenant: about 30 days of made-up leads, conversations, bookings and
 * handoffs, so a fresh install shows a populated inbox and analytics page. LOCAL DEMO ONLY.
 *
 * Every sample lead has an `@sample.invalid` email and a +1 737 555 phone number, so they are easy
 * to spot and to delete. Deterministic (seeded random), and
 * idempotent: does nothing if the tenant already has sample leads.
 */
import { and, eq, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as s from "./schema";

export const SAMPLE_EMAIL_DOMAIN = "sample.invalid";

export interface DemoHistoryOptions {
  slug?: string;
  days?: number;
  leadsPerDay?: number;
  now?: Date;
  /** Random seed; the same seed gives the same history. */
  seed?: number;
}

type Kind = "booked" | "offered" | "quiet" | "disqualified" | "handoff" | "opted_out";
type Msg = { dir: "in" | "out"; author: "lead" | "ai" | "human"; body: string; atSec: number };
type Tool = { name: string; input: unknown; output: unknown };
type Run = {
  atSec: number;
  trigger?: "follow_up";
  stateBefore: State;
  stateAfter: State;
  outcome: string;
  tools: Tool[];
};
type State = (typeof s.conversations.$inferInsert)["state"] & string;

const FIRST = [
  "Priya",
  "Marco",
  "Lena",
  "Daniel",
  "Aisha",
  "Tom",
  "Sofia",
  "James",
  "Mei",
  "Carlos",
  "Hannah",
  "Omar",
  "Grace",
  "Lucas",
  "Nina",
  "Ethan",
  "Zoe",
  "Ravi",
  "Emma",
  "Diego",
  "Chloe",
  "Noah",
  "Ana",
  "Ben",
  "Leah",
  "Sam",
  "Maya",
  "Jonah",
  "Isla",
  "Victor",
];
const LAST = [
  "Shah",
  "Rossi",
  "Berg",
  "Kim",
  "Khan",
  "Reed",
  "Lopez",
  "Ng",
  "Brooks",
  "Silva",
  "Park",
  "Hayes",
];
const AREAS = ["Austin", "Round Rock", "Cedar Park", "Pflugerville", "Georgetown", "South Austin"];
const TIMELINES = ["0-3 months", "3-6 months", "6-12 months"] as const;

/** Small deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
  };
}

const TZ = "America/Chicago";
const label = (d: Date) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  })
    .format(d)
    .replace(/^(\w{3}), (\w{3} \d+), /, "$1 $2, ");

/** Hour (0-23) and weekday (0 = Sunday) of a moment in the business time zone. */
function local(d: Date) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    hour: "numeric",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(d);
  const hour = Number(p.find((x) => x.type === "hour")!.value);
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    p.find((x) => x.type === "weekday")!.value,
  );
  return { hour, wd };
}

/** Next `n` weekday business-hour starts (9:00-16:30, half hours) after `from`, a few hours apart. */
function slotsAfter(from: Date, n: number, r: ReturnType<typeof rng>): Date[] {
  const out: Date[] = [];
  let t = new Date(Math.ceil((from.getTime() + 3 * 3600_000) / 1_800_000) * 1_800_000);
  while (out.length < n) {
    const { hour, wd } = local(t);
    if (wd >= 1 && wd <= 5 && hour >= 9 && hour < 17) {
      out.push(t);
      t = new Date(t.getTime() + r.int(3, 20) * 3600_000);
    } else t = new Date(t.getTime() + 1_800_000);
  }
  return out;
}

function kindFor(x: number): Kind {
  if (x < 0.38) return "booked";
  if (x < 0.52) return "offered";
  if (x < 0.72) return "quiet";
  if (x < 0.8) return "disqualified";
  if (x < 0.95) return "handoff";
  return "opted_out";
}

interface Plan {
  kind: Kind;
  state: State;
  messages: Msg[];
  runs: Run[];
  fields: Record<string, unknown>;
  booking?: { startsAt: Date; atSec: number };
  handoff?: {
    reason: "requested_human" | "legal" | "unanswerable";
    detail: string;
    atSec: number;
    resolvedSec?: number;
  };
  optedOutSec?: number;
}

/** One made-up conversation. Times are seconds after the lead's first message. */
function plan(r: ReturnType<typeof rng>, start: Date, name: string): Plan {
  const kind = kindFor(r.next());
  const area = r.pick(AREAS);
  const intent = r.next() < 0.75 ? "buy" : "sell";
  const budget = r.pick([325, 380, 450, 520, 600, 750, 900]) * 1000;
  const timeline = r.pick(TIMELINES);
  const msgs: Msg[] = [];
  const runs: Run[] = [];
  let t = 0;
  // Speed to lead: most replies land in 5-25 s; a few are slower (provider retries).
  const reply = () => (t += r.next() < 0.93 ? r.int(5, 25) : r.int(61, 140));
  const leadGap = () => (t += r.int(60, 1500));
  const lead = (body: string) => msgs.push({ dir: "in", author: "lead", body, atSec: leadGap() });
  const ai = (body: string, run: Omit<Run, "atSec">) => {
    const at = reply();
    msgs.push({ dir: "out", author: "ai", body, atSec: at });
    runs.push({ ...run, atSec: at });
  };
  const verb = intent === "buy" ? "buy a home" : "sell our house";
  const fields: Record<string, unknown> = { intent, area };

  msgs.push({
    dir: "in",
    author: "lead",
    body: `Hi, I'm ${name}. We're looking to ${verb} in ${area}.`,
    atSec: 0,
  });
  if (kind === "opted_out") {
    ai(`AI assistant for Acme Realty: Hi ${name}! Happy to help. What price range are you considering?`, {
      stateBefore: "NEW",
      stateAfter: "QUALIFYING",
      outcome: "replied",
      tools: [{ name: "update_lead_fields", input: { fields }, output: { saved: fields } }],
    });
    lead("STOP");
    msgs.push({
      dir: "out",
      author: "ai",
      body: "You're unsubscribed and won't get more messages. Reply START to resume.",
      atSec: t + 1,
    });
    return { kind, state: "OPTED_OUT", messages: msgs, runs, fields, optedOutSec: t };
  }
  ai(
    `AI assistant for Acme Realty: Hi ${name}! ${area} is a great choice. What price range are you considering?`,
    {
      stateBefore: "NEW",
      stateAfter: "QUALIFYING",
      outcome: "replied",
      tools: [
        {
          name: "update_lead_fields",
          input: { fields },
          output: { saved: fields, still_missing: ["budget_usd", "timeline"] },
        },
      ],
    },
  );

  if (kind === "disqualified") {
    const low = r.pick([45, 60, 80]) * 1000;
    lead(`Honestly our budget is about $${low / 1000}k, and we'd like to move soon.`);
    Object.assign(fields, { budget_usd: low, timeline: "0-3 months" });
    ai(
      "Thanks for sharing that. Our agents focus on homes above $100k, so we may not be the best fit right now, but we'd be glad to help if your plans change.",
      {
        stateBefore: "QUALIFYING",
        stateAfter: "DISQUALIFIED",
        outcome: "replied",
        tools: [
          {
            name: "update_lead_fields",
            input: { fields: { budget_usd: low } },
            output: { disqualified_by: "budget_usd lt 100000" },
          },
          { name: "mark_disqualified", input: { reason: "budget under minimum" }, output: { ok: true } },
        ],
      },
    );
    return { kind, state: "DISQUALIFIED", messages: msgs, runs, fields };
  }

  if (kind === "handoff") {
    const h = r.pick([
      {
        reason: "requested_human",
        q: "Can I just talk to a real person please?",
        d: "Lead asked for a person",
      },
      {
        reason: "legal",
        q: "Do we need a lawyer to look at the HOA contract before we sign?",
        d: "Legal question",
      },
      {
        reason: "unanswerable",
        q: "What did the house on Maple St sell for last month?",
        d: "Not in the knowledge base",
      },
    ] as const);
    lead(h.q);
    ai("Good question. I'm bringing in one of our agents, who will reply here shortly.", {
      stateBefore: "QUALIFYING",
      stateAfter: "HANDOFF",
      outcome: "handoff",
      tools: [],
    });
    const at = t;
    const resolved = r.next() < 0.7;
    if (resolved) {
      t += r.int(300, 3600);
      msgs.push({
        dir: "out",
        author: "human",
        body: `Hi ${name}, this is Avery from Acme Realty. Happy to help with that. When is a good time to call?`,
        atSec: t,
      });
    }
    return {
      kind,
      state: "HANDOFF",
      messages: msgs,
      runs,
      fields,
      handoff: { reason: h.reason, detail: h.d, atSec: at, resolvedSec: resolved ? t : undefined },
    };
  }

  if (kind === "quiet") {
    if (r.next() < 0.5) {
      lead(`Somewhere around ${budget / 1000}k I think.`);
      fields.budget_usd = budget;
      ai("That helps, thanks. When are you hoping to move?", {
        stateBefore: "QUALIFYING",
        stateAfter: "QUALIFYING",
        outcome: "replied",
        tools: [
          {
            name: "update_lead_fields",
            input: { fields: { budget_usd: budget } },
            output: { still_missing: ["timeline"] },
          },
        ],
      });
    }
    t += 86_400;
    msgs.push({
      dir: "out",
      author: "ai",
      body: `Hi ${name}, just checking in. Are you still thinking about ${area}? Happy to help whenever you're ready.`,
      atSec: t,
    });
    runs.push({
      atSec: t,
      trigger: "follow_up",
      stateBefore: "QUALIFYING",
      stateAfter: "QUALIFYING",
      outcome: "replied",
      tools: [],
    });
    return { kind, state: "QUALIFYING", messages: msgs, runs, fields };
  }

  // booked / offered: qualify, then offer three times.
  lead(`Budget is around ${budget / 1000}k, and we'd like to move within ${timeline.replace("0-", "")}.`);
  Object.assign(fields, { budget_usd: budget, timeline });
  if (r.next() < 0.6) fields.preapproved = true;
  const slots = slotsAfter(new Date(start.getTime() + t * 1000), 3, r);
  const offered = slots.map((d, i) => ({ id: `s_${i + 1}`, label: label(d) }));
  ai(
    `Great, thank you! I can set up a call with one of our agents: ${offered.map((o) => o.label).join(", ")}. Which works best?`,
    {
      stateBefore: "QUALIFYING",
      stateAfter: "BOOKING",
      outcome: "replied",
      tools: [
        {
          name: "update_lead_fields",
          input: { fields: { budget_usd: budget, timeline } },
          output: { still_missing: [] },
        },
        { name: "mark_qualified", input: {}, output: { ok: true } },
        { name: "get_available_slots", input: {}, output: { slots: offered, lead_time_zone: TZ } },
      ],
    },
  );
  if (kind === "offered") return { kind, state: "BOOKING", messages: msgs, runs, fields };

  const pick = r.int(0, 2);
  lead(["The first one works.", "Second one please.", "Let's do the last one."][pick]!);
  ai(`You're all set for ${offered[pick]!.label}. An agent will call you then. Talk soon, ${name}!`, {
    stateBefore: "BOOKING",
    stateAfter: "BOOKED",
    outcome: "replied",
    tools: [
      {
        name: "book_appointment",
        input: { slot_id: offered[pick]!.id },
        output: { ok: true, label: offered[pick]!.label },
      },
    ],
  });
  return {
    kind,
    state: "BOOKED",
    messages: msgs,
    runs,
    fields,
    booking: { startsAt: slots[pick]!, atSec: t },
  };
}

export async function seedDemoHistory(
  migratorUrl: string,
  opts: DemoHistoryOptions = {},
): Promise<{ created: number; skipped: boolean }> {
  const slug = opts.slug ?? "acme-realty";
  const days = opts.days ?? 30;
  const perDay = opts.leadsPerDay ?? 3;
  const now = opts.now ?? new Date();
  const r = rng(opts.seed ?? 42);
  const client = postgres(migratorUrl, { max: 1, onnotice: () => {} });
  const db = drizzle(client, { schema: s });
  try {
    const [org] = await db.select().from(s.organizations).where(eq(s.organizations.slug, slug));
    if (!org) throw new Error(`no organization "${slug}": run pnpm db:seed first`);
    const orgId = org.id;
    const [existing] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.leads)
      .where(and(eq(s.leads.organizationId, orgId), like(s.leads.email, `%@${SAMPLE_EMAIL_DOMAIN}`)));
    if (existing!.n > 0) return { created: 0, skipped: true };

    const sources = await db.select().from(s.leadSources).where(eq(s.leadSources.organizationId, orgId));
    const [rule] = await db.select().from(s.bookingRules).where(eq(s.bookingRules.organizationId, orgId));
    const [member] = await db.select().from(s.memberships).where(eq(s.memberships.organizationId, orgId));
    const [cal] = await db
      .select()
      .from(s.integrations)
      .where(and(eq(s.integrations.organizationId, orgId), eq(s.integrations.kind, "calendar")));
    const calendarKey = String((cal?.config as { calendarId?: string } | null)?.calendarId ?? `mock:${slug}`);
    const busy = (
      await db.select().from(s.appointments).where(eq(s.appointments.calendarKey, calendarKey))
    ).map((a) => [a.startsAt.getTime(), a.endsAt.getTime()] as const);
    const durMs = (rule?.durationMin ?? 30) * 60_000;
    const free = (t: number) => busy.every(([a, b]) => t + durMs <= a || t >= b);

    // Midnight today in the business time zone (to the hour; good enough for sample data).
    const { hour: nowHour } = local(now);
    const midnight = Math.floor(now.getTime() / 3_600_000) * 3_600_000 - nowHour * 3_600_000;
    let created = 0;
    await db.transaction(async (tx) => {
      for (let d = days; d >= 0; d--) {
        const n = Math.max(0, perDay + r.int(-2, 2));
        for (let i = 0; i < n; i++) {
          // Leads arrive between 8 AM and 9 PM local time.
          const start = new Date(midnight - d * 86_400_000 + r.int(8 * 3600, 21 * 3600) * 1000);
          if (start > now) continue;
          const name = `${r.pick(FIRST)}`;
          const full = `${name} ${r.pick(LAST)}`;
          const p = plan(r, start, name);
          // Drop events that would be in the future (today's leads are mid-conversation).
          const at = (sec: number) => new Date(start.getTime() + sec * 1000);
          const msgs = p.messages.filter((m) => at(m.atSec) <= now);
          const runs = p.runs.filter((x) => at(x.atSec) <= now);
          const lastRun = runs.at(-1);
          const state = msgs.length === p.messages.length ? p.state : (lastRun?.stateAfter ?? "NEW");
          const channel = r.next() < 0.8 ? ("sms" as const) : ("email" as const);
          const idx = created;
          const src = r.next();
          const sourceId = src < 0.45 ? sources[0]?.id : src < 0.85 ? sources[1]?.id : null;

          const [lead] = await tx
            .insert(s.leads)
            .values({
              organizationId: orgId,
              sourceId: sourceId ?? null,
              name: full,
              phone: `+1737555${String(idx).padStart(4, "0")}`,
              email: `${full.toLowerCase().replace(" ", ".")}.${idx}@${SAMPLE_EMAIL_DOMAIN}`,
              timezone: TZ,
              tzConfidence: "inferred",
              fields: p.fields,
              stage: state,
              optedOutAt: p.optedOutSec !== undefined && at(p.optedOutSec) <= now ? at(p.optedOutSec) : null,
              createdAt: start,
              updatedAt: at(msgs.at(-1)!.atSec),
            })
            .returning();
          const lastIn = msgs.filter((m) => m.dir === "in").at(-1);
          const lastOut = msgs.filter((m) => m.dir === "out").at(-1);
          const handedOff = p.handoff && at(p.handoff.atSec) <= now;
          const [conv] = await tx
            .insert(s.conversations)
            .values({
              organizationId: orgId,
              leadId: lead!.id,
              channel,
              state,
              control: handedOff ? "human" : "ai",
              stateBeforeHandoff: handedOff ? "QUALIFYING" : null,
              version: runs.length,
              lastInboundAt: lastIn ? at(lastIn.atSec) : null,
              lastOutboundAt: lastOut ? at(lastOut.atSec) : null,
              createdAt: start,
              updatedAt: at(msgs.at(-1)!.atSec),
            })
            .returning();

          const runIds = new Map<number, string>();
          for (const run of runs) {
            const reply = msgs.find((m) => m.atSec === run.atSec && m.dir === "out")?.body ?? null;
            const [row] = await tx
              .insert(s.agentRuns)
              .values({
                organizationId: orgId,
                conversationId: conv!.id,
                trigger: run.trigger ?? (run.stateBefore === "NEW" ? "new_lead" : "inbound"),
                provider: "gemini",
                model: "gemini-3.5-flash-lite",
                promptVersion: "1.0.1",
                stateBefore: run.stateBefore,
                stateAfter: run.stateAfter,
                inputTokens: r.int(2200, 6800),
                outputTokens: r.int(90, 300),
                costMicros: 0,
                latencyMs: r.int(1400, 9000),
                confidence: run.outcome === "handoff" ? 0.4 : 0.85 + r.next() * 0.15,
                outcome: run.outcome as "replied",
                output: { sent: reply, sample: true },
                createdAt: at(run.atSec - 3),
                finishedAt: at(run.atSec),
              })
              .returning();
            runIds.set(run.atSec, row!.id);
            let seq = 0;
            for (const tool of run.tools)
              await tx.insert(s.toolCalls).values({
                organizationId: orgId,
                agentRunId: row!.id,
                seq: seq++,
                name: tool.name,
                input: tool.input as object,
                output: tool.output as object,
                status: "ok",
                latencyMs: r.int(2, 80),
                createdAt: at(run.atSec - 2),
              });
          }

          for (const m of msgs)
            await tx.insert(s.messages).values({
              organizationId: orgId,
              conversationId: conv!.id,
              direction: m.dir,
              channel,
              author: m.author,
              authorUserId: m.author === "human" ? (member?.userId ?? null) : null,
              body: m.body,
              subject: channel === "email" && m.atSec === 0 ? "Home search" : null,
              status: m.dir === "in" ? "received" : "delivered",
              processedAt: m.dir === "in" ? at(m.atSec + 1) : null,
              agentRunId: m.dir === "out" ? (runIds.get(m.atSec) ?? null) : null,
              createdAt: at(m.atSec),
              updatedAt: at(m.atSec),
            });

          if (handedOff)
            await tx.insert(s.handoffs).values({
              organizationId: orgId,
              conversationId: conv!.id,
              reason: p.handoff!.reason,
              detail: p.handoff!.detail,
              assignedUserId: member?.userId ?? null,
              resolvedAt:
                p.handoff!.resolvedSec !== undefined && at(p.handoff!.resolvedSec) <= now
                  ? at(p.handoff!.resolvedSec)
                  : null,
              createdAt: at(p.handoff!.atSec),
            });

          if (p.booking && rule && state === "BOOKED") {
            let startsAt = p.booking.startsAt.getTime();
            while (!free(startsAt)) startsAt += 1_800_000;
            busy.push([startsAt, startsAt + durMs]);
            const past = startsAt + durMs < now.getTime();
            await tx.insert(s.appointments).values({
              organizationId: orgId,
              leadId: lead!.id,
              conversationId: conv!.id,
              bookingRuleId: rule.id,
              calendarKey,
              startsAt: new Date(startsAt),
              endsAt: new Date(startsAt + durMs),
              leadTimezone: TZ,
              status: past ? (r.next() < 0.85 ? "completed" : "no_show") : "confirmed",
              idempotencyKey: `sample:${lead!.id}`,
              createdAt: at(p.booking.atSec),
              updatedAt: at(p.booking.atSec),
            });
          }
          created++;
        }
      }
    });
    return { created, skipped: false };
  } finally {
    await client.end({ timeout: 5 });
  }
}
