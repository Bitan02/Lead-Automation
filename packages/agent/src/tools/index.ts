import { createHash } from "node:crypto";
import { RetryableError, UnknownOutcomeError } from "@repo/integrations";
import {
  and,
  cancelScheduledFor,
  eq,
  getPgError,
  inArray,
  PG,
  scheduleReminders,
  schema as s,
  sql,
} from "@repo/db";
import { z } from "zod";
import { computeSlots, isValidZone, type Slot } from "../slots";
import { nextState, type ToolName } from "../state-machine";
import type { Question, ToolContext, ToolResult } from "./context";

export * from "./context";

export interface ToolDef<I = unknown> {
  name: ToolName;
  description: string;
  input: z.ZodType<I>;
  run(ctx: ToolContext, input: I): Promise<ToolResult>;
}

const err = (error: string, extra: ToolResult = {}): ToolResult => ({ error, ...extra });
const OFFER_TTL_MS = 30 * 60_000;

// ---------------------------------------------------------------------------------------------

function coerce(q: Question, v: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (v === null || v === undefined || v === "") return { ok: false, error: "empty value" };
  switch (q.type) {
    case "number": {
      if (typeof v === "number" && Number.isFinite(v)) return { ok: true, value: v };
      const m = String(v)
        .toLowerCase()
        .replace(/[$,\s]/g, "")
        .match(/^(\d+(?:\.\d+)?)(k|m)?$/);
      if (!m) return { ok: false, error: `expected a number, got ${JSON.stringify(v)}` };
      const n = Number(m[1]) * (m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : 1);
      return { ok: true, value: n };
    }
    case "boolean":
      if (typeof v === "boolean") return { ok: true, value: v };
      if (/^(yes|true|y)$/i.test(String(v))) return { ok: true, value: true };
      if (/^(no|false|n)$/i.test(String(v))) return { ok: true, value: false };
      return { ok: false, error: "expected yes/no" };
    case "enum": {
      const hit = q.options?.find((o) => o.toLowerCase() === String(v).toLowerCase());
      return hit
        ? { ok: true, value: hit }
        : { ok: false, error: `must be one of: ${q.options?.join(", ")}` };
    }
    default:
      return { ok: true, value: String(v).slice(0, 500) };
  }
}

function disqualified(questions: Question[], fields: Record<string, unknown>): string | null {
  for (const q of questions) {
    const rule = q.disqualifyIf;
    const v = fields[q.key];
    if (!rule || v === undefined) continue;
    const hit =
      (rule.op === "eq" && v === rule.value) ||
      (rule.op === "neq" && v !== rule.value) ||
      (rule.op === "lt" && typeof v === "number" && v < Number(rule.value)) ||
      (rule.op === "gt" && typeof v === "number" && v > Number(rule.value)) ||
      (rule.op === "in" && Array.isArray(rule.value) && rule.value.includes(v));
    if (hit) return `${q.key} ${rule.op} ${JSON.stringify(rule.value)}`;
  }
  return null;
}

const updateLeadFields: ToolDef<{ fields: Record<string, string | number | boolean> }> = {
  name: "update_lead_fields",
  description:
    "Save facts the lead stated about themselves. Keys must be qualification question keys, or name, email, timezone (IANA). Only record what the lead actually said.",
  input: z.object({ fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }),
  async run(ctx, { fields }) {
    const saved: Record<string, unknown> = {};
    const rejected: Record<string, string> = {};
    const leadPatch: Partial<typeof s.leads.$inferInsert> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (k === "name") {
        if (!ctx.lead.name) leadPatch.name = String(v).slice(0, 200);
        saved[k] = v;
      } else if (k === "email") {
        const e = String(v).trim().toLowerCase();
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && !ctx.lead.email) leadPatch.email = e;
        else rejected[k] = "invalid or already set";
      } else if (k === "timezone") {
        if (isValidZone(String(v))) {
          leadPatch.timezone = String(v);
          leadPatch.tzConfidence = "confirmed";
          ctx.leadTz = String(v);
          saved[k] = v;
        } else rejected[k] = "not an IANA time zone";
      } else {
        const q = ctx.questions.find((x) => x.key === k);
        if (!q) {
          rejected[k] = "unknown field";
          continue;
        }
        const c = coerce(q, v);
        if (c.ok) saved[k] = c.value;
        else rejected[k] = c.error;
      }
    }
    const fieldsOnly = Object.fromEntries(
      Object.entries(saved).filter(([k]) => k !== "name" && k !== "timezone"),
    );
    const merged = { ...ctx.lead.fields, ...fieldsOnly };
    const [lead] = await ctx.tx
      .update(s.leads)
      .set({ ...leadPatch, fields: merged })
      .where(eq(s.leads.id, ctx.lead.id))
      .returning();
    ctx.lead = lead!;
    const missing = ctx.questions
      .filter((q) => q.required && ctx.lead.fields[q.key] === undefined)
      .map((q) => q.key);
    // Tell the model about a disqualifying answer: it can't see the business's rules.
    const dq = disqualified(ctx.questions, ctx.lead.fields);
    return {
      saved,
      rejected,
      still_missing: missing,
      ...(dq
        ? {
            disqualified_by: dq,
            next: "This answer rules the lead out. Call mark_disqualified, then close politely without offering a call.",
          }
        : {}),
    };
  },
};

const getBusinessInfo: ToolDef<{ query: string }> = {
  name: "get_business_info",
  description:
    "Search the business's knowledge base (services, fees, hours, location, policies). Use before stating any business fact.",
  input: z.object({ query: z.string().min(1).max(300) }),
  async run(ctx, { query }) {
    // Search chunk text plus its document title (a "Fees" document may never say "fee" in its body).
    const doc = sql`(${s.kbChunks.tsv} || to_tsvector('english', ${s.kbDocuments.title}))`;
    const search = (q: ReturnType<typeof sql>) =>
      ctx.tx
        .select({ title: s.kbDocuments.title, content: s.kbChunks.content })
        .from(s.kbChunks)
        .innerJoin(s.kbDocuments, eq(s.kbDocuments.id, s.kbChunks.documentId))
        .where(sql`${doc} @@ ${q}`)
        .orderBy(sql`ts_rank(${doc}, ${q}) desc`)
        .limit(4);
    let results = await search(sql`websearch_to_tsquery('english', ${query})`);
    if (results.length === 0) {
      // websearch is AND-ish; retry with OR over the words so "what are your fees?" still hits.
      const words = query.toLowerCase().match(/[a-z]{3,}/g) ?? [];
      if (words.length) results = await search(sql`to_tsquery('english', ${words.join(" | ")})`);
    }
    for (const r of results) ctx.facts.push(r.content);
    if (results.length === 0)
      return { results: [], note: "Nothing found. Do not guess; offer to have the team follow up." };
    return { results };
  },
};

const markQualified: ToolDef<Record<string, never>> = {
  name: "mark_qualified",
  description:
    "Mark the lead qualified once every required question is answered and no disqualifying answer was given.",
  input: z.object({}).loose() as unknown as z.ZodType<Record<string, never>>,
  async run(ctx) {
    const missing = ctx.questions
      .filter((q) => q.required && ctx.lead.fields[q.key] === undefined)
      .map((q) => q.key);
    if (missing.length) return err(`missing required fields: ${missing.join(", ")}`);
    const dq = disqualified(ctx.questions, ctx.lead.fields);
    if (dq) return err(`a disqualifying answer was given (${dq}); call mark_disqualified instead`);
    if (!nextState(ctx.state, "qualified")) return err(`cannot qualify from ${ctx.state}`);
    ctx.causes.push("qualified");
    ctx.state = nextState(ctx.state, "qualified")!;
    return { ok: true, state: ctx.state };
  },
};

const markDisqualified: ToolDef<{ reason: string }> = {
  name: "mark_disqualified",
  description:
    "Mark the lead disqualified. Only allowed when an answer matches one of the business's disqualifying rules.",
  input: z.object({ reason: z.string().min(1).max(300) }),
  async run(ctx) {
    const dq = disqualified(ctx.questions, ctx.lead.fields);
    if (!dq) return err("no disqualifying rule matches the lead's answers; keep qualifying or hand off");
    if (!nextState(ctx.state, "disqualified")) return err(`cannot disqualify from ${ctx.state}`);
    ctx.causes.push("disqualified");
    ctx.state = nextState(ctx.state, "disqualified")!;
    return { ok: true, rule: dq };
  },
};

const requestHumanHandoff: ToolDef<{
  reason: "requested_human" | "anger" | "legal" | "medical" | "unanswerable";
  detail?: string;
}> = {
  name: "request_human_handoff",
  description:
    "Hand the conversation to a person: the lead asked for one, is upset, raises legal or medical matters, or asks something you cannot answer from the knowledge base.",
  input: z.object({
    reason: z.enum(["requested_human", "anger", "legal", "medical", "unanswerable"]),
    detail: z.string().max(500).optional(),
  }),
  async run(ctx, input) {
    ctx.handoff = { reason: input.reason, detail: input.detail };
    return {
      ok: true,
      note: "A team member will take over after your reply. Tell the lead someone will follow up shortly.",
    };
  },
};

// ---------------------------------------------------------------------------------------------
// Calendar

async function activeRule(ctx: ToolContext) {
  const [rule] = await ctx.tx
    .select()
    .from(s.bookingRules)
    .where(eq(s.bookingRules.active, true))
    .orderBy(s.bookingRules.createdAt)
    .limit(1);
  return rule;
}

async function findSlots(
  ctx: ToolContext,
  window: { from?: Date; to?: Date } = {},
): Promise<{ slots: Slot[]; calendarKey: string } | { error: string }> {
  const rule = await activeRule(ctx);
  if (!rule) return { error: "no booking rule configured" };
  const calendarKey = ctx.calendarKey;
  const horizonEnd = new Date(ctx.now.getTime() + (rule.maxDaysAhead + 1) * 86_400_000);
  // Providers that own availability (Cal.com) give bookable times; others give busy time.
  const candidates = ctx.calendar.availableSlots
    ? await ctx.calendar.availableSlots(calendarKey, ctx.now, horizonEnd)
    : undefined;
  const external = candidates ? [] : await ctx.calendar.freeBusy(calendarKey, ctx.now, horizonEnd);
  const ours = await ctx.tx
    .select({ start: s.appointments.startsAt, end: s.appointments.endsAt })
    .from(s.appointments)
    .where(
      and(
        eq(s.appointments.calendarKey, calendarKey),
        inArray(s.appointments.status, ["pending", "confirmed"]),
      ),
    );
  const slots = computeSlots({
    rule: { ...rule, workingHours: rule.workingHours },
    businessTz: ctx.businessTz,
    leadTz: ctx.leadTz,
    busy: [...external, ...ours],
    now: ctx.now,
    from: window.from,
    to: window.to,
    candidates,
  });
  return { slots, calendarKey };
}

async function offer(ctx: ToolContext, slots: Slot[]) {
  const expires = new Date(ctx.now.getTime() + OFFER_TTL_MS);
  if (!ctx.offeredThisTurn) {
    const prev = ctx.conversation;
    const live = prev.offeredSlotsExpireAt && prev.offeredSlotsExpireAt >= ctx.now;
    ctx.shownBefore = live ? (prev.offeredSlots ?? []).map((x) => x.startUtc) : [];
  }
  await ctx.tx
    .update(s.conversations)
    .set({ offeredSlots: slots, offeredSlotsExpireAt: expires })
    .where(eq(s.conversations.id, ctx.conversation.id));
  ctx.conversation = { ...ctx.conversation, offeredSlots: slots, offeredSlotsExpireAt: expires };
  ctx.offeredThisTurn = true;
  for (const sl of slots) ctx.facts.push(sl.label);
  const cause = ctx.state === "BOOKED" ? "reschedule" : "slots_offered";
  const to = nextState(ctx.state, cause);
  if (to) {
    ctx.causes.push(cause);
    ctx.state = to;
  }
}

const getAvailableSlots: ToolDef<{ from_date?: string; to_date?: string }> = {
  name: "get_available_slots",
  description:
    "Find open appointment times. Returns up to 3 slots with ids and labels in the lead's time zone. Offer ONLY these labels.",
  input: z.object({
    from_date: z.iso.date().optional().describe("YYYY-MM-DD, earliest day the lead wants"),
    to_date: z.iso.date().optional().describe("YYYY-MM-DD, latest day the lead wants"),
  }),
  async run(ctx, input) {
    // A date before today (a model guessing the wrong year) would only ever find nothing: ignore it.
    const yesterday = ctx.now.getTime() - 86_400_000;
    const from = input.from_date ? new Date(`${input.from_date}T00:00:00Z`) : undefined;
    const toDay = input.to_date ? new Date(`${input.to_date}T00:00:00Z`) : undefined;
    const r = await findSlots(ctx, {
      from: from && from.getTime() >= yesterday ? from : undefined,
      to: toDay && toDay.getTime() >= yesterday ? new Date(toDay.getTime() + 2 * 86_400_000) : undefined,
    });
    if ("error" in r) return err(r.error);
    await offer(ctx, r.slots);
    return { slots: r.slots.map((x) => ({ id: x.id, label: x.label })), lead_time_zone: ctx.leadTz };
  },
};

async function book(ctx: ToolContext, slotId: string, mode: "book" | "reschedule"): Promise<ToolResult> {
  const offered = ctx.conversation.offeredSlots ?? [];
  const slot = offered.find((o) => o.id === slotId);
  if (!slot) return err(`slot ${slotId} was not offered; call get_available_slots and offer those`);
  // Book only a time the lead has seen and picked, never one found in this same turn. Fetching the
  // slots again before booking is fine as long as this time was in an earlier offer.
  if (ctx.offeredThisTurn && !(ctx.shownBefore ?? []).includes(slot.startUtc))
    return err(
      "the lead hasn't seen these times yet: offer them in your reply and book after the lead picks one",
    );
  if (!ctx.conversation.offeredSlotsExpireAt || ctx.conversation.offeredSlotsExpireAt < ctx.now) {
    return err("the offered slots expired; call get_available_slots again");
  }
  const rule = await activeRule(ctx);
  if (!rule) return err("no booking rule configured");
  const calendarKey = ctx.calendarKey;
  const start = new Date(slot.startUtc);
  const end = new Date(slot.endUtc);

  const [existing] = await ctx.tx
    .select()
    .from(s.appointments)
    .where(
      and(eq(s.appointments.leadId, ctx.lead.id), inArray(s.appointments.status, ["pending", "confirmed"])),
    )
    .orderBy(sql`${s.appointments.startsAt} desc`)
    .limit(1);
  if (existing && existing.startsAt.getTime() === start.getTime()) {
    return { ok: true, label: slot.label, appointment_id: existing.id, note: "already booked" };
  }
  if (existing && mode === "book" && ctx.state !== "BOOKING")
    return err("the lead already has an appointment; use reschedule_appointment");

  const alternatives = async () => {
    const r = await findSlots(ctx);
    if ("error" in r) return [];
    await offer(ctx, r.slots);
    return r.slots.map((x) => ({ id: x.id, label: x.label }));
  };

  // 1. Claim the time in our database first. The EXCLUDE constraint rejects overlaps (savepoint).
  // Earlier bookings of this same time that ended (cancelled, moved) keep their keys; a new
  // booking of it gets the next generation, so it isn't mistaken for the old one.
  const baseKey = `conv:${ctx.conversation.id}:${slot.startUtc}`;
  const ended = await ctx.tx
    .select({ n: sql<number>`count(*)::int` })
    .from(s.appointments)
    .where(
      and(
        sql`${s.appointments.idempotencyKey} = ${baseKey} or ${s.appointments.idempotencyKey} like ${`${baseKey}#%`}`,
        inArray(s.appointments.status, ["cancelled", "rescheduled", "no_show", "completed"]),
      ),
    );
  const generation = ended[0]?.n ?? 0;
  const idempotencyKey = generation ? `${baseKey}#${generation}` : baseKey;
  // Stable across retries: if this turn rolls back after the calendar write, the retry finds the
  // event it already created instead of mistaking it for someone else's booking.
  const eventId = bookingEventId(idempotencyKey);
  let appointmentId: string;
  try {
    const [appt] = await ctx.tx.transaction((sp) =>
      sp
        .insert(s.appointments)
        .values({
          organizationId: ctx.orgId,
          leadId: ctx.lead.id,
          conversationId: ctx.conversation.id,
          bookingRuleId: rule.id,
          calendarKey,
          startsAt: start,
          endsAt: end,
          leadTimezone: ctx.leadTz,
          status: "pending",
          idempotencyKey,
          rescheduledFromId: existing?.id,
        })
        .returning({ id: s.appointments.id }),
    );
    appointmentId = appt!.id;
  } catch (e) {
    const pg = getPgError(e);
    if (pg?.code === PG.EXCLUSION_VIOLATION)
      return { ok: false, reason: "slot_taken", alternatives: await alternatives() };
    if (pg?.code === PG.UNIQUE_VIOLATION) {
      const [again] = await ctx.tx
        .select()
        .from(s.appointments)
        .where(eq(s.appointments.idempotencyKey, idempotencyKey));
      if (again && (again.status === "confirmed" || again.status === "pending"))
        return { ok: true, label: slot.label, appointment_id: again.id };
      return { ok: false, reason: "slot_taken", alternatives: await alternatives() };
    }
    throw e;
  }

  // 2. Live re-check against the calendar (someone may have taken it outside our system), unless
  // the event there is our own from an earlier attempt of this same booking.
  const ours = await ctx.calendar.findEvent(calendarKey, eventId, { start, end });
  if (!ours) {
    const taken = ctx.calendar.availableSlots
      ? !(await ctx.calendar.availableSlots(calendarKey, new Date(start.getTime() - 60_000), end)).some(
          (c) => c.start.getTime() === start.getTime(),
        )
      : (await ctx.calendar.freeBusy(calendarKey, start, end)).length > 0;
    if (taken) {
      await ctx.tx
        .update(s.appointments)
        .set({ status: "cancelled", cancelReason: "conflict" })
        .where(eq(s.appointments.id, appointmentId));
      return { ok: false, reason: "slot_taken", alternatives: await alternatives() };
    }
  }

  // 3. Write the event (synchronous by design, D7) and confirm. Creating an existing id is a no-op.
  let ev = ours;
  if (!ev) {
    try {
      ev = await ctx.calendar.createEvent({
        id: eventId,
        calendarKey,
        start,
        end,
        title: `${rule.meetingType}: ${ctx.lead.name ?? ctx.lead.phone ?? ctx.lead.email ?? "lead"}`,
        attendeeEmail: ctx.lead.email ?? undefined,
        attendeeName: ctx.lead.name ?? undefined,
        attendeePhone: ctx.lead.phone ?? undefined,
        attendeeTimeZone: ctx.leadTz,
      });
    } catch (e) {
      if (e instanceof UnknownOutcomeError) {
        // The provider may or may not have made the booking. Keep the time held (pending); the
        // reconciler checks the provider and tells the lead either way.
        ctx.facts.push(slot.label);
        return {
          ok: false,
          reason: "confirming",
          label: slot.label,
          note: "The calendar did not answer in time. Tell the lead you are confirming this time and will text them as soon as it is locked in. Do not say it is booked.",
        };
      }
      if (e instanceof RetryableError) throw e; // whole turn retries; the pending row rolls back
      await ctx.tx
        .update(s.appointments)
        .set({ status: "cancelled", cancelReason: "provider_error" })
        .where(eq(s.appointments.id, appointmentId));
      throw e;
    }
  }
  await ctx.tx
    .update(s.appointments)
    .set({ status: "confirmed", providerEventId: ev.eventId })
    .where(eq(s.appointments.id, appointmentId));
  if (!ctx.sandbox)
    await scheduleReminders(
      ctx.tx,
      { organizationId: ctx.orgId, appointmentId, conversationId: ctx.conversation.id, startsAt: start },
      ctx.now,
    );
  if (existing) {
    await ctx.tx
      .update(s.appointments)
      .set({ status: "rescheduled" })
      .where(eq(s.appointments.id, existing.id));
    await cancelScheduledFor(ctx.tx, existing.id);
    if (existing.providerEventId)
      await ctx.calendar.cancelEvent(existing.calendarKey, existing.providerEventId);
  }
  await ctx.tx
    .update(s.conversations)
    .set({ offeredSlots: [], offeredSlotsExpireAt: null })
    .where(eq(s.conversations.id, ctx.conversation.id));
  ctx.conversation = { ...ctx.conversation, offeredSlots: [], offeredSlotsExpireAt: null };
  ctx.facts.push(slot.label);
  const to = nextState(ctx.state, "booked");
  if (to) {
    ctx.causes.push("booked");
    ctx.state = to;
  }
  return { ok: true, label: slot.label, appointment_id: appointmentId };
}

const bookAppointment: ToolDef<{ slot_id: string }> = {
  name: "book_appointment",
  description:
    "Book one of the slots returned by get_available_slots, by its id, once the lead has picked it.",
  input: z.object({ slot_id: z.string().min(1).max(20) }),
  run: (ctx, { slot_id }) => book(ctx, slot_id, "book"),
};

const rescheduleAppointment: ToolDef<{ slot_id: string }> = {
  name: "reschedule_appointment",
  description: "Move the lead's existing appointment to one of the slots returned by get_available_slots.",
  input: z.object({ slot_id: z.string().min(1).max(20) }),
  run: (ctx, { slot_id }) => book(ctx, slot_id, "reschedule"),
};

const cancelAppointment: ToolDef<{ reason?: string }> = {
  name: "cancel_appointment",
  description: "Cancel the lead's upcoming appointment when they ask to.",
  input: z.object({ reason: z.string().max(300).optional() }),
  async run(ctx, { reason }) {
    const [appt] = await ctx.tx
      .select()
      .from(s.appointments)
      .where(
        and(eq(s.appointments.leadId, ctx.lead.id), inArray(s.appointments.status, ["pending", "confirmed"])),
      )
      .limit(1);
    if (!appt) return err("the lead has no upcoming appointment");
    await ctx.tx
      .update(s.appointments)
      .set({ status: "cancelled", cancelReason: reason ?? "lead request" })
      .where(eq(s.appointments.id, appt.id));
    await cancelScheduledFor(ctx.tx, appt.id);
    if (appt.providerEventId) await ctx.calendar.cancelEvent(appt.calendarKey, appt.providerEventId);
    const to = nextState(ctx.state, "cancelled");
    if (to) {
      ctx.causes.push("cancelled");
      ctx.state = to;
    }
    return { ok: true };
  },
};

export const TOOLS: Record<ToolName, ToolDef<never>> = {
  update_lead_fields: updateLeadFields,
  get_business_info: getBusinessInfo,
  mark_qualified: markQualified,
  mark_disqualified: markDisqualified,
  request_human_handoff: requestHumanHandoff,
  get_available_slots: getAvailableSlots,
  book_appointment: bookAppointment,
  reschedule_appointment: rescheduleAppointment,
  cancel_appointment: cancelAppointment,
} as unknown as Record<ToolName, ToolDef<never>>;

/** Our calendar event id for a booking: stable per idempotency key, valid as a Google event id. */
export function bookingEventId(idempotencyKey: string): string {
  return createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32);
}
