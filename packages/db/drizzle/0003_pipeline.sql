CREATE TABLE "mock_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"channel" text NOT NULL,
	"to_address" text NOT NULL,
	"from_address" text NOT NULL,
	"subject" text,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mock_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP INDEX "conversations_org_lead_idx";--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "subject" text;--> statement-breakpoint
ALTER TABLE "mock_messages" ADD CONSTRAINT "mock_messages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mock_messages_org_created_idx" ON "mock_messages" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "mock_messages_idempotency_idx" ON "mock_messages" USING btree ("organization_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_lead_channel_uq" ON "conversations" USING btree ("lead_id","channel");--> statement-breakpoint
CREATE POLICY "mock_messages_tenant_isolation" ON "mock_messages" AS PERMISSIVE FOR ALL TO "app_user" USING ("mock_messages"."organization_id" = current_org_id()) WITH CHECK ("mock_messages"."organization_id" = current_org_id());--> statement-breakpoint
CREATE POLICY "mock_messages_system_access" ON "mock_messages" AS PERMISSIVE FOR ALL TO "app_system" USING (true) WITH CHECK (true);