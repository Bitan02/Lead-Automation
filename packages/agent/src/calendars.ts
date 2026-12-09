import { and, eq, ne, schema as s, type TenantTx } from "@repo/db";
import {
  CalendarAuthError,
  FatalError,
  GoogleCalendar,
  CalcomCalendar,
  MockCalendar,
  type CalendarAdapter,
  type Fetch,
  type GoogleOAuthClient,
} from "@repo/integrations";
import { decryptSecret, type KeyRing } from "@repo/shared/crypto";

export type IntegrationRow = typeof s.integrations.$inferSelect;

/** Builds the adapter for a tenant's calendar integration. */
export type CalendarResolver = (row: IntegrationRow) => CalendarAdapter;

/** Secrets of an integration are stored as encrypted JSON, bound to the row id. */
export function integrationSecret<T>(keyRing: KeyRing, row: IntegrationRow): T {
  if (!row.secretCiphertext || !row.dekCiphertext || row.keyVersion === null)
    throw new FatalError(`integration ${row.id} has no stored credentials`);
  return JSON.parse(
    decryptSecret(
      keyRing,
      { ciphertext: row.secretCiphertext, wrappedDek: row.dekCiphertext, keyVersion: row.keyVersion },
      `integration:${row.id}`,
    ),
  ) as T;
}

/**
 * The calendar the agent books on: the active booking rule's integration if it names one, else
 * the tenant's calendar integration. Disconnected integrations are ignored.
 */
export async function loadCalendarIntegration(
  tx: TenantTx,
  ruleIntegrationId: string | null | undefined,
): Promise<IntegrationRow | undefined> {
  if (ruleIntegrationId) {
    const [row] = await tx
      .select()
      .from(s.integrations)
      .where(and(eq(s.integrations.id, ruleIntegrationId), ne(s.integrations.status, "disconnected")));
    if (row) return row;
  }
  const [row] = await tx
    .select()
    .from(s.integrations)
    .where(and(eq(s.integrations.kind, "calendar"), ne(s.integrations.status, "disconnected")))
    .orderBy(s.integrations.createdAt)
    .limit(1);
  return row;
}

/**
 * Our key for a calendar: part of the appointments no-overlap constraint, so it must be stable
 * and the same for everyone booking on that calendar.
 */
export function calendarKeyOf(row: IntegrationRow | undefined, orgId: string): string {
  const cfg = row?.config ?? {};
  if (typeof cfg.calendarKey === "string") return cfg.calendarKey;
  if (typeof cfg.calendarId === "string") return cfg.calendarId;
  return `org:${orgId}`;
}

/** Stands in for a calendar that can't be used; every call explains why, so the agent hands off. */
export class UnavailableCalendar implements CalendarAdapter {
  readonly name = "unavailable";
  constructor(private readonly reason: string) {}
  private fail(): never {
    throw new FatalError(this.reason);
  }
  freeBusy = async () => this.fail();
  createEvent = async () => this.fail();
  cancelEvent = async () => this.fail();
  findEvent = async () => this.fail();
}

export interface ResolverOptions {
  keyRing?: KeyRing;
  google?: GoogleOAuthClient;
  fetch?: Fetch;
  /** Mark the integration as needing reconnection (and tell staff, Phase 5). */
  onAuthRevoked?: (integrationId: string, err: CalendarAuthError) => Promise<void> | void;
}

/**
 * Adapters are cached per integration (and its last update), so access tokens are reused across
 * agent turns and a reconnect starts fresh.
 */
export function createCalendarResolver(o: ResolverOptions): CalendarResolver {
  const cache = new Map<string, CalendarAdapter>();
  const mock = new MockCalendar();
  return (row) => {
    if (row.status === "error")
      return new UnavailableCalendar(
        "The business's calendar connection needs to be reconnected; a team member will follow up.",
      );
    if (row.provider === "mock") return mock;
    const key = `${row.id}:${row.updatedAt.getTime()}`;
    const hit = cache.get(key);
    if (hit) return hit;
    let adapter: CalendarAdapter;
    if (row.provider === "google") {
      if (!o.google)
        return new UnavailableCalendar(
          "Google Calendar is not configured on this server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).",
        );
      if (!o.keyRing) return new UnavailableCalendar("Encryption keys are not configured on this server.");
      const secret = integrationSecret<{ refreshToken: string }>(o.keyRing, row);
      adapter = new GoogleCalendar({
        ...o.google,
        refreshToken: secret.refreshToken,
        calendarId: typeof row.config.calendarId === "string" ? row.config.calendarId : "primary",
        fetch: o.fetch,
        onAuthRevoked: (err) => o.onAuthRevoked?.(row.id, err),
      });
    } else if (row.provider === "calcom") {
      if (!o.keyRing) return new UnavailableCalendar("Encryption keys are not configured on this server.");
      const secret = integrationSecret<{ apiKey: string }>(o.keyRing, row);
      const eventTypeId = Number(row.config.eventTypeId);
      if (!Number.isInteger(eventTypeId))
        return new UnavailableCalendar("The Cal.com connection has no event type.");
      adapter = new CalcomCalendar({ apiKey: secret.apiKey, eventTypeId, fetch: o.fetch });
    } else {
      return new UnavailableCalendar(`Calendar provider ${row.provider} is not supported.`);
    }
    cache.set(key, adapter);
    return adapter;
  };
}
