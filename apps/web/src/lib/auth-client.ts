"use client";
import { ac, roles } from "@repo/auth/permissions";
import { magicLinkClient, organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/** Same-origin: requests go to /api/auth on this app and are proxied to the API. */
export const authClient = createAuthClient({
  plugins: [organizationClient({ ac, roles }), magicLinkClient()],
});
