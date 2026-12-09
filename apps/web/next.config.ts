import type { NextConfig } from "next";

const apiUrl = process.env.API_INTERNAL_URL ?? "http://localhost:4000";

const nextConfig: NextConfig = {
  // The browser only ever talks to this origin; auth and API calls are proxied to apps/api, so
  // session cookies are first-party and SameSite=Lax works.
  async rewrites() {
    return [
      { source: "/api/auth/:path*", destination: `${apiUrl}/api/auth/:path*` },
      { source: "/v1/:path*", destination: `${apiUrl}/v1/:path*` },
    ];
  },
  transpilePackages: ["@repo/auth"],
  poweredByHeader: false,
  output: "standalone",
};

export default nextConfig;
