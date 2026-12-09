ALTER TABLE "organizations" ADD COLUMN "onboarded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "is_sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Tenants that were already configured before the onboarding wizard existed count as onboarded.
UPDATE "organizations" SET "onboarded_at" = now() WHERE "id" IN (SELECT "organization_id" FROM "agent_settings");--> statement-breakpoint
-- Live inbox (ADR-0014): every committed change to a conversation, its messages, agent runs or
-- handoffs notifies listeners with ids only. NOTIFY is delivered on commit, and identical payloads
-- in one transaction are sent once.
CREATE FUNCTION "notify_inbox"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify(
    'inbox_events',
    json_build_object(
      'o', NEW.organization_id,
      'c', to_jsonb(NEW) ->> TG_ARGV[0],
      'k', TG_TABLE_NAME
    )::text
  );
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "conversations_notify_inbox" AFTER INSERT OR UPDATE ON "conversations" FOR EACH ROW EXECUTE FUNCTION "notify_inbox"('id');--> statement-breakpoint
CREATE TRIGGER "messages_notify_inbox" AFTER INSERT OR UPDATE ON "messages" FOR EACH ROW EXECUTE FUNCTION "notify_inbox"('conversation_id');--> statement-breakpoint
CREATE TRIGGER "agent_runs_notify_inbox" AFTER INSERT OR UPDATE ON "agent_runs" FOR EACH ROW EXECUTE FUNCTION "notify_inbox"('conversation_id');--> statement-breakpoint
CREATE TRIGGER "handoffs_notify_inbox" AFTER INSERT OR UPDATE ON "handoffs" FOR EACH ROW EXECUTE FUNCTION "notify_inbox"('conversation_id');
