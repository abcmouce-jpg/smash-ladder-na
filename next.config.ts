import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";

// No script-src: AdSense and Sentry inject at runtime, so that needs a nonce pipeline first
// No HSTS either, Vercel already sets it
const securityHeaders = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: {
    // Which releases `next upgrade --agent` targets when it is run without a
    // policy: "security" takes the earliest release that clears a published
    // advisory, rather than jumping to whatever is newest. Build and runtime
    // behaviour is untouched — this only picks the default for that command,
    // so it is not a feature flag and nothing here reads it at request time.
    //
    // Set when 16.4.1 was upgraded to 16.4.6 for the advisories listed in
    // that commit, so the next such upgrade stays on the same conservative
    // policy instead of depending on who types the flag.
    agentUpgrade: "security",
  },
  images: {
    remotePatterns: [{ protocol: "https", hostname: "cdn.discordapp.com" }],
  },
  // The sets feed moved to /live, and the Board was renamed to /friendlies —
  // permanent so existing links (Discord posts, bookmarks, search results) keep
  // resolving instead of 404ing.
  async redirects() {
    return [
      { source: "/sets", destination: "/live", permanent: true },
      { source: "/board", destination: "/friendlies", permanent: true },
    ];
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default withSentryConfig(nextConfig, {
  silent: true,
  // No org/project/authToken — source map upload is skipped, so stack
  // traces in Sentry won't be de-minified, but error capture itself
  // works fully without it.
});
