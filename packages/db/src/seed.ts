/**
 * Seeds the demo tenant "Acme Realty". Idempotent: does nothing if the org already exists.
 * Runs as `migrator` (the table owner, which row-level security does not restrict).
 *
 * Demo sign-in (LOCAL DEV ONLY): owner@acme-realty.test / the SEED_OWNER_PASSWORD env var,
 * default `acme-demo-password`.
 */
import { fileURLToPath } from "node:url";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { newId } from "@repo/shared";
import { encryptSecret, parseKeyRing, type KeyRing } from "@repo/shared/crypto";
import * as s from "./schema";

export interface SeedOptions {
  slug?: string;
  name?: string;
  ownerEmail?: string;
  ownerPassword?: string;
  smsNumber?: string;
  /** Signing secret for the demo webhook lead source, encrypted with this key ring. */
  webhookSecret?: { secret: string; keyRing: KeyRing };
}

export async function seed(
  migratorUrl: string,
  opts: SeedOptions = {},
): Promise<{ orgId: string; ownerId: string }> {
  const slug = opts.slug ?? "acme-realty";
  const name = opts.name ?? "Acme Realty";
  const ownerEmail = opts.ownerEmail ?? "owner@acme-realty.test";
  const ownerPassword = opts.ownerPassword ?? "acme-demo-password";
  const smsNumber = opts.smsNumber ?? "+15125550100";
  const client = postgres(migratorUrl, { max: 1, onnotice: () => {} });
  const db = drizzle(client, { schema: s });
  try {
    const existing = await db.select().from(s.organizations).where(eq(s.organizations.slug, slug));
    if (existing[0]) {
      const [m] = await db
        .select()
        .from(s.memberships)
        .where(eq(s.memberships.organizationId, existing[0].id));
      return { orgId: existing[0].id, ownerId: m!.userId };
    }

    return await db.transaction(async (tx) => {
      const [org] = await tx
        .insert(s.organizations)
        .values({
          name,
          slug,
          timezone: "America/Chicago",
          monthlyLlmBudgetCents: 2000,
          onboardedAt: new Date(),
        })
        .returning();
      const orgId = org!.id;

      const [owner] = await tx
        .insert(s.users)
        .values({ name: "Avery Owner", email: ownerEmail, emailVerified: true })
        .returning();
      await tx.insert(s.accounts).values({
        accountId: owner!.id,
        providerId: "credential",
        userId: owner!.id,
        password: await hashPassword(ownerPassword),
      });
      await tx.insert(s.memberships).values({ organizationId: orgId, userId: owner!.id, role: "owner" });

      await tx.insert(s.agentSettings).values({
        organizationId: orgId,
        businessName: name,
        businessSummary:
          "Acme Realty is a residential real estate agency in Austin, Texas. We help buyers find homes " +
          "in Austin and nearby suburbs and help sellers list and market their homes.",
        tone: "warm, concise, professional; first names; no emojis",
        discloseAi: true,
        hardRules: [
          "Never quote a home price, commission or fee that is not in the knowledge base.",
          "Never give legal, tax or mortgage advice; offer a call with an agent instead.",
        ],
        handoffNotifyEmails: [ownerEmail],
      });

      await tx.insert(s.qualificationConfigs).values({
        organizationId: orgId,
        questions: [
          {
            key: "intent",
            prompt: "Are you looking to buy, sell, or both?",
            type: "enum",
            options: ["buy", "sell", "both"],
            required: true,
          },
          {
            key: "area",
            prompt: "Which neighborhoods or cities are you interested in?",
            type: "text",
            required: true,
          },
          {
            key: "budget_usd",
            prompt: "What price range are you considering?",
            type: "number",
            required: true,
            disqualifyIf: { op: "lt", value: 100000 },
          },
          {
            key: "timeline",
            prompt: "When are you hoping to move?",
            type: "enum",
            options: ["0-3 months", "3-6 months", "6-12 months", "12+ months"],
            required: true,
          },
          {
            key: "preapproved",
            prompt: "Are you pre-approved for a mortgage?",
            type: "boolean",
            required: false,
          },
        ],
      });

      const weekday = [{ start: "09:00", end: "17:00" }];
      await tx.insert(s.bookingRules).values({
        organizationId: orgId,
        meetingType: "Buyer consultation (phone)",
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 15,
        workingHours: {
          "1": weekday,
          "2": weekday,
          "3": weekday,
          "4": weekday,
          "5": weekday,
          "6": [{ start: "10:00", end: "14:00" }],
        },
        minNoticeMin: 120,
        maxDaysAhead: 14,
      });

      const docs = [
        {
          title: "Services",
          body: "We represent buyers and sellers of single-family homes, condos and townhomes in Austin, Round Rock, Cedar Park, Pflugerville and Georgetown. Buyer representation includes home search, showings, offer negotiation and closing coordination.",
        },
        {
          title: "Fees",
          body: "Buyer consultations are free. Seller listing commission is discussed in a listing consultation and depends on the home; we do not quote it by message.",
        },
        {
          title: "Office",
          body: "Our office is at 500 Congress Ave, Suite 200, Austin, TX 78701. Office hours are Monday to Friday 9am to 5pm and Saturday 10am to 2pm Central Time.",
        },
      ];
      for (const d of docs) {
        const [doc] = await tx
          .insert(s.kbDocuments)
          .values({ organizationId: orgId, ...d })
          .returning();
        await tx.insert(s.kbChunks).values({ organizationId: orgId, documentId: doc!.id, content: d.body });
      }

      const webhookSourceId = newId();
      const enc = opts.webhookSecret
        ? encryptSecret(
            opts.webhookSecret.keyRing,
            opts.webhookSecret.secret,
            `lead_source:${webhookSourceId}`,
          )
        : undefined;
      await tx.insert(s.leadSources).values([
        {
          organizationId: orgId,
          kind: "form",
          name: "Website contact form",
          publicKey: `${slug}-website-form`,
          preferredChannel: "sms",
        },
        {
          organizationId: orgId,
          id: webhookSourceId,
          kind: "webhook",
          name: "Zapier (Facebook Lead Ads)",
          secretCiphertext: enc?.ciphertext,
          dekCiphertext: enc?.wrappedDek,
          keyVersion: enc?.keyVersion,
          publicKey: `${slug}-zapier`,
          preferredChannel: "sms",
        },
      ]);
      await tx.insert(s.channelAddresses).values([
        { organizationId: orgId, channel: "sms", address: smsNumber },
        { organizationId: orgId, channel: "email", address: `leads@${slug}.test` },
      ]);
      await tx.insert(s.integrations).values([
        { organizationId: orgId, kind: "calendar", provider: "mock", config: { calendarId: `mock:${slug}` } },
        { organizationId: orgId, kind: "crm", provider: "mock" },
        { organizationId: orgId, kind: "messaging", provider: "mock", config: { fromNumber: smsNumber } },
      ]);

      const [seq] = await tx
        .insert(s.followUpSequences)
        .values({ organizationId: orgId, name: "Default nudges" })
        .returning();
      await tx.insert(s.followUpSteps).values([
        {
          organizationId: orgId,
          sequenceId: seq!.id,
          stepNo: 1,
          delayMinutes: 60 * 24,
          templateHint: "gentle check-in",
        },
        {
          organizationId: orgId,
          sequenceId: seq!.id,
          stepNo: 2,
          delayMinutes: 60 * 24 * 3,
          templateHint: "share one useful fact, ask one question",
        },
        {
          organizationId: orgId,
          sequenceId: seq!.id,
          stepNo: 3,
          delayMinutes: 60 * 24 * 7,
          templateHint: "last message, leave the door open",
        },
      ]);

      return { orgId, ownerId: owner!.id };
    });
  } finally {
    await client.end({ timeout: 5 });
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const url = process.env.DATABASE_MIGRATOR_URL;
  if (!url) {
    process.stderr.write("DATABASE_MIGRATOR_URL is required\n");
    process.exit(1);
  }
  const keys = process.env.ENCRYPTION_KEYS;
  const active = Number(process.env.ENCRYPTION_ACTIVE_KEY_VERSION ?? "1");
  seed(url, {
    ownerPassword: process.env.SEED_OWNER_PASSWORD || undefined,
    // Demo Zapier source secret, so the signed lead webhook can be tried locally (see RUNBOOK).
    webhookSecret: keys
      ? { secret: "acme-zapier-demo-secret", keyRing: parseKeyRing(keys, active) }
      : undefined,
  })
    .then(({ orgId }) => process.stdout.write(`seeded Acme Realty (${orgId})\n`))
    .catch((err: unknown) => {
      process.stderr.write(`seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
