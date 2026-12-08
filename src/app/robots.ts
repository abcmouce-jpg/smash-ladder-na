import type { MetadataRoute } from "next";
import { siteOrigin } from "@/lib/site-url";

// SEO-tool crawlers (backlink/rank checkers, not search engines — indexing
// here buys them nothing we get anything back from) found hammering
// /players/[id] at Vercel-bill-noticing volume: AhrefsBot alone accounted
// for a meaningful share of a month's ~31M CDN requests, repeatedly
// re-crawling the same profile pages within seconds of each other. These
// generally do respect robots.txt (unlike a scraper ignoring it outright),
// so a flat disallow is worth it even before/alongside Vercel Firewall's
// Bot Protection rule.
const BLOCKED_CRAWLER_USER_AGENTS = ["AhrefsBot", "SemrushBot", "SiteAuditBot", "MJ12bot", "DotBot", "BLEXBot"];

// No SEO value and/or gated behind sign-in — nothing here is useful for a
// crawler to index, and /admin doubles as noise we'd rather not advertise
// the existence of. /analytics renders a "sign in to see this" line and
// nothing else to anyone signed out, which is what a crawler is, and
// /join-discord is the interstitial Auth.js redirects a sign-in to when the
// account is not in the Discord server — a step in a flow, not a page.
//
// /lobby is deliberately NOT here. It was, briefly, on the same reasoning
// as /analytics — but it now explains the ranked queue to a signed-out
// visitor (see SignedOutLobbyExplainer) instead of showing them one sign-in
// line, so it is a page about the thing this whole site does and belongs in
// Search. It stays in AD_SCRIPT_DISABLED_PATHS all the same: having
// something worth crawling is a separate question from wanting ad requests
// firing next to somebody's live match.
const NO_CRAWL_PATHS = ["/admin", "/api/", "/settings", "/analytics", "/join-discord"];

// Google's ad crawlers do not read the "*" group at all. Each of these
// three is documented as a special-case crawler whose robots.txt note is
// the same sentence: "The global user agent (*) is ignored."
// (developers.google.com/search/docs/crawling-indexing/google-special-case-crawlers
// — AdsBot, AdsBot Mobile Web and Mediapartners-Google.) So the disallow
// list above has never applied to the crawlers AdSense actually sends: a
// fetch as AdsBot-Google on 2026-12-08 got 200 on /settings, which the "*"
// group has disallowed all along.
//
// They have to be named explicitly to be told anything, so they are. Every
// path in the list is one AD_SCRIPT_DISABLED_PATHS in layout.tsx already
// keeps adsbygoogle.js off (or /admin and /api/, which serve no ads
// either), so nothing here costs ad coverage or ad relevance on a page
// that actually carries ads — it only stops the ad crawlers fetching
// sign-in walls. Note this is about what the ad crawlers *fetch*; AdSense
// reviews the whole site either way ("we may review all pages of your
// site, not just the sign-up URL" — support.google.com/adsense/answer/81904),
// and a noindex tag does not take a page out of that, since noindex is a
// Search directive and has to be crawled to be read at all.
const AD_CRAWLER_USER_AGENTS = ["AdsBot-Google", "AdsBot-Google-Mobile", "Mediapartners-Google"];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: NO_CRAWL_PATHS,
      },
      ...AD_CRAWLER_USER_AGENTS.map((userAgent) => ({ userAgent, allow: "/", disallow: NO_CRAWL_PATHS })),
      ...BLOCKED_CRAWLER_USER_AGENTS.map((userAgent) => ({ userAgent, disallow: "/" })),
    ],
    // Must name the origin actually serving this robots.txt — a sitemap on a
    // different host is cross-domain and ignored.
    sitemap: `${siteOrigin()}/sitemap.xml`,
  };
}
