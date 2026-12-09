/** Job payloads. Small and id-based: processors load current state from Postgres. */
export interface IngestJob {
  webhookEventId: string;
}

export type AgentTrigger = "inbound" | "new_lead" | "follow_up" | "reminder" | "sandbox";

export interface AgentJob {
  conversationId: string;
  trigger: AgentTrigger;
}

export interface DispatchJob {
  outboxId: string;
}

export interface ScheduledJob {
  scheduledJobId: string;
}
