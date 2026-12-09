/**
 * pnpm simulate: chat with the agent from a terminal, against the local database, as a new lead.
 * Sandbox mode: replies are stored as delivered and never reach a provider; quiet hours are off.
 * Uses LLM_PROVIDER/LLM_MODEL/LLM_API_KEY from .env (mock by default).
 *
 *   pnpm simulate [--org <slug>] [--channel sms|email] [--name "Ana Diaz"]
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { createDatabase, eq, schema as s } from "@repo/db";
import { MockCalendar } from "@repo/integrations";
import { createLogger } from "@repo/shared/logger";
import { createLlm } from "../llm";
import { runAgentTurn, type RunResult } from "../runner";

const { values: args } = parseArgs({
  options: { org: { type: "string" }, channel: { type: "string", default: "sms" }, name: { type: "string" } },
});

const env = process.env;
if (!env.DATABASE_URL || !env.DATABASE_SYSTEM_URL) {
  process.stderr.write("DATABASE_URL and DATABASE_SYSTEM_URL are required (copy .env.example to .env)\n");
  process.exit(1);
}
const channel = args.channel === "email" ? "email" : "sms";
const db = createDatabase({ url: env.DATABASE_URL, systemUrl: env.DATABASE_SYSTEM_URL });
const llm = createLlm({
  provider: (env.LLM_PROVIDER as "mock") || "mock",
  model: env.LLM_MODEL || undefined,
  apiKey: env.LLM_API_KEY || undefined,
});
const deps = {
  db,
  llm,
  calendar: new MockCalendar(),
  logger: createLogger({ name: "simulate", level: "silent" }),
};

const dim = (t: string) => `\x1b[2m${t}\x1b[0m`;
const bold = (t: string) => `\x1b[1m${t}\x1b[0m`;

async function main() {
  const orgs = await db.withSystem((tx) =>
    tx
      .select({ id: s.organizations.id, slug: s.organizations.slug, name: s.organizations.name })
      .from(s.organizations),
  );
  const org = args.org ? orgs.find((o) => o.slug === args.org) : orgs[0];
  if (!org)
    throw new Error(
      args.org ? `no organization with slug ${args.org}` : "no organizations: run pnpm db:seed",
    );

  const stamp = Date.now().toString().slice(-7);
  const { convId, leadId } = await db.withTenant(org.id, async (tx) => {
    const [lead] = await tx
      .insert(s.leads)
      .values({
        organizationId: org.id,
        name: args.name ?? `Simulator ${stamp}`,
        phone: channel === "sms" ? `+1555${stamp}` : null,
        email: channel === "email" ? `sim-${stamp}@simulator.invalid` : null,
      })
      .returning();
    const [conv] = await tx
      .insert(s.conversations)
      .values({ organizationId: org.id, leadId: lead!.id, channel })
      .returning();
    await tx.insert(s.messages).values({
      organizationId: org.id,
      conversationId: conv!.id,
      direction: "in",
      channel,
      author: "system",
      body: "New lead from the simulator",
      providerId: `sim-${stamp}`,
      status: "received",
    });
    return { convId: conv!.id, leadId: lead!.id };
  });

  process.stdout.write(
    `${bold(org.name)} ${dim(`(${org.slug})`)}  model: ${llm.name}/${llm.model}  channel: ${channel}\n`,
  );
  process.stdout.write(dim("Type as the lead. Commands: /state  /quit\n\n"));
  show(
    await runAgentTurn(deps, { orgId: org.id, conversationId: convId, trigger: "new_lead", sandbox: true }),
  );

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    if (!process.stdin.isTTY) process.stdout.write(`${bold("you>")} ${line}\n`);
    if (line === "/quit" || line === "/exit") break;
    if (line === "/state") {
      const [lead] = await db.withTenant(org.id, (tx) =>
        tx.select().from(s.leads).where(eq(s.leads.id, leadId)),
      );
      const [conv] = await db.withTenant(org.id, (tx) =>
        tx.select().from(s.conversations).where(eq(s.conversations.id, convId)),
      );
      const view = {
        state: conv!.state,
        control: conv!.control,
        fields: lead!.fields,
        offered: conv!.offeredSlots.map((o) => `${o.id} ${o.label}`),
      };
      process.stdout.write(dim(`${JSON.stringify(view, null, 2)}\n`));
      continue;
    }
    await db.withTenant(org.id, (tx) =>
      tx.insert(s.messages).values({
        organizationId: org.id,
        conversationId: convId,
        direction: "in",
        channel,
        author: "lead",
        body: line,
        providerId: `sim-${Date.now()}`,
        status: "received",
      }),
    );
    show(
      await runAgentTurn(deps, { orgId: org.id, conversationId: convId, trigger: "inbound", sandbox: true }),
    );
    if (process.stdin.isTTY) rl.setPrompt(bold("you> "));
  }
  rl.close();
}

function show(r: RunResult) {
  if (r.reply) process.stdout.write(`${bold("agent>")} ${r.reply}\n`);
  const tools = r.toolCalls?.map((t) => (t.status === "ok" ? t.name : `${t.name}(${t.status})`)).join(", ");
  const flags = (r.guardrails ?? []).map((g) => `${String(g.check)}:${String(g.result)}`).join(", ");
  const cost = r.usage?.costMicros ? `  $${(r.usage.costMicros / 1e6).toFixed(5)}` : "";
  process.stdout.write(
    dim(
      `  [${r.outcome}${r.reason ? `: ${r.reason}` : ""}] ${r.stateBefore ?? ""} -> ${r.stateAfter ?? ""}` +
        `${tools ? `  tools: ${tools}` : ""}${flags ? `  guards: ${flags}` : ""}${cost}\n\n`,
    ),
  );
}

main()
  .catch((err: unknown) => {
    process.stderr.write(`simulate failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  })
  .finally(() => db.close());
