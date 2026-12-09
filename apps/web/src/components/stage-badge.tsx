import { Badge, type BadgeTone } from "@/components/ui/badge";
import { STAGE_LABEL } from "@/lib/format";
import type { Stage } from "@/lib/types";

const TONE: Record<Stage, BadgeTone> = {
  NEW: "neutral",
  ENGAGED: "blue",
  QUALIFYING: "blue",
  QUALIFIED: "indigo",
  BOOKING: "indigo",
  BOOKED: "green",
  NURTURE: "violet",
  DISQUALIFIED: "neutral",
  HANDOFF: "amber",
  OPTED_OUT: "red",
};

export function StageBadge({ stage }: { stage: Stage }) {
  return <Badge tone={TONE[stage]}>{STAGE_LABEL[stage]}</Badge>;
}
