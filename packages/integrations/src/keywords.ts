/**
 * Carrier keywords, handled in code before any LLM sees the message (CTIA guidance and Twilio's
 * default lists). Only a message that is *just* the keyword counts: "please cancel my appointment"
 * is a normal message for the agent, but a bare "CANCEL" is an opt-out, as carriers treat it
 * (risk R1 in docs/ARCHITECTURE.md).
 */
const OPT_OUT = new Set([
  "STOP",
  "STOPALL",
  "STOP ALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "OPTOUT",
  "OPT OUT",
  "REVOKE",
]);
/** Opt-in keywords only take effect for a lead who is opted out ("YES" is otherwise a normal reply). */
const OPT_IN = new Set(["START", "UNSTOP", "YES"]);
const HELP = new Set(["HELP", "INFO"]);

export type Keyword = "opt_out" | "opt_in" | "help";

export function classifyKeyword(body: string): Keyword | null {
  const word = body
    .trim()
    .toUpperCase()
    .replace(/[\s.!?,;:'"()-]+$/g, "")
    .replace(/^[\s.!?,;:'"()-]+/g, "")
    .replace(/\s+/g, " ");
  if (OPT_OUT.has(word)) return "opt_out";
  if (OPT_IN.has(word)) return "opt_in";
  if (HELP.has(word)) return "help";
  return null;
}
