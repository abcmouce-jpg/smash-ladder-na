import type { MetadataRoute } from "next";
import { prisma } from "@/lib/db";
import { siteOrigin } from "@/lib/site-url";
import { PUBLISHES_SPANISH, HAS_KOFI, HAS_COMMUNITY_GUIDES } from "@/lib/site";
import { characterPageTarget, characterSlug, type SmashCharacter } from "@/lib/characters";
import { weekIdFor, weeksWithSets } from "@/lib/weekly-report";
import { PUBLISHABLE_GUIDE_CHARS } from "@/lib/character-guides";

// Profiles are deliberately NOT listed. They are templated stat pages — a
// name, a rating and a match table, about 2,400 characters of which ~200 is
// the shared nav — and there were 1,236 of them against 32 pages with prose
// on them, so 97.5% of what this file advertised was the "templated bulk"
// the characterEntries comment below already refuses to submit. AdSense
// refused the site ten times through 2026-10, every message pointing at
// content quantity and quality and none of them at anything else; a sitemap
// that is almost entirely generated pages is the clearest version of that
// complaint we were sending ourselves.
//
// Dropping them costs very little. Measured 2026-11-01 in Search Console:
// profiles took 5 of 96 clicks, against 83 for the home page. And a sitemap
// is an invitation, not a fence — every profile stays linked from the
// leaderboard, stays crawlable, and the ones already indexed stay indexed.
// Restore playerEntries from git history if the trade ever looks wrong.

/**
 * One entry per fighter that someone has actually written about.
 *
 * Not the whole roster: a page for a fighter with no write-ups is its usage
 * numbers and nothing else, and eighty-odd of those is the templated bulk
 * that got this site refused by AdSense in the first place. A character earns
 * a sitemap entry once there is enough prose on it to be worth reading —
 * PUBLISHABLE_GUIDE_CHARS, not merely a non-zero number of guides, which let
 * an 8-character write-up advertise a page — and loses nothing by waiting:
 * the page still exists and is still linked from the stats table.
 */
async function characterEntries(siteUrl: string): Promise<MetadataRoute.Sitemap> {
  if (!HAS_COMMUNITY_GUIDES) return [];
  const written = await prisma.characterGuide.findMany({
    where: { hiddenAt: null },
    select: { character: true, updatedAt: true, content: true },
  });
  // characterPageTarget is what /characters/[name] serves, so this advertises
  // exactly the URLs that exist: echoes folded into their base, and nothing
  // for "Random" (a queue option, not a fighter — and someone has tagged a
  // guide with it).
  //
  // Summed per group rather than per guide, because the page shows all of a
  // fighter's write-ups together: three short ones that add up to a read are
  // worth advertising, and one that does not is not.
  const latestByGroup = new Map<SmashCharacter, Date>();
  const charsByGroup = new Map<SmashCharacter, number>();
  for (const guide of written) {
    const group = characterPageTarget(guide.character);
    if (!group) continue;
    const seen = latestByGroup.get(group);
    if (!seen || seen < guide.updatedAt) latestByGroup.set(group, guide.updatedAt);
    charsByGroup.set(group, (charsByGroup.get(group) ?? 0) + guide.content.trim().length);
  }
  return [...latestByGroup]
    .filter(([character]) => (charsByGroup.get(character) ?? 0) >= PUBLISHABLE_GUIDE_CHARS)
    .map(([character, lastModified]) => ({
      url: `${siteUrl}/characters/${characterSlug(character)}`,
      lastModified,
      changeFrequency: "weekly" as const,
      priority: 0.6,
    }));
}

/**
 * The weekly reports, newest first.
 *
 * These are generated pages, like the profiles the comment at the top of this
 * file refuses to list — but a week report is a few hundred words of prose
 * over four tables of numbers that exist nowhere else, and there is one per
 * week rather than one per account. Half a year of them is 26 URLs, not
 * 5,900. The week still running is left out: it would change under the
 * crawler every day and read as a different page each time.
 */
async function reportEntries(siteUrl: string): Promise<MetadataRoute.Sitemap> {
  const current = weekIdFor(new Date());
  const weeks = await weeksWithSets(REPORT_WEEKS_LISTED + 1);
  return weeks
    .filter((week) => week.id !== current)
    .slice(0, REPORT_WEEKS_LISTED)
    .map((week) => ({
      url: `${siteUrl}/reports/${week.id}`,
      changeFrequency: "yearly" as const,
      priority: 0.5,
    }));
}

const REPORT_WEEKS_LISTED = 26;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // Resolved per request rather than hardcoded: a sitemap that names a
  // different origin than the one serving it is treated as cross-domain and
  // ignored, which is exactly what happened while this was pinned to the
  // bare vercel.app domain instead of the custom one.
  const SITE_URL = siteOrigin();
  const now = new Date();
  return [
    { url: SITE_URL, lastModified: now, changeFrequency: "daily", priority: 1 },
    ...(PUBLISHES_SPANISH
      ? [{ url: `${SITE_URL}/es`, lastModified: now, changeFrequency: "daily" as const, priority: 0.9 }]
      : []),
    { url: `${SITE_URL}/about`, lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    { url: `${SITE_URL}/leaderboard`, lastModified: now, changeFrequency: "daily", priority: 0.9 },
    { url: `${SITE_URL}/stats`, lastModified: now, changeFrequency: "daily", priority: 0.7 },
    { url: `${SITE_URL}/reports`, lastModified: now, changeFrequency: "weekly", priority: 0.7 },
    ...(await reportEntries(SITE_URL)),
    { url: `${SITE_URL}/friendlies`, lastModified: now, changeFrequency: "hourly", priority: 0.5 },
    { url: `${SITE_URL}/tournaments`, lastModified: now, changeFrequency: "weekly", priority: 0.7 },
    { url: `${SITE_URL}/live`, lastModified: now, changeFrequency: "hourly", priority: 0.6 },
    // Worth crawling despite the private-notes half: the Guides tab is public
    // and community-authored, so there's real content behind it signed out.
    { url: `${SITE_URL}/notes`, lastModified: now, changeFrequency: "daily", priority: 0.5 },
    // The index the fighter pages hang off. It was a redirect until
    // 2026-12-09, so the entries below were advertised here and linked from
    // nowhere on the site; listing the index alongside them means the set is
    // reachable by following links as well as by reading this file.
    ...(HAS_COMMUNITY_GUIDES
      ? [
          {
            url: `${SITE_URL}/characters`,
            lastModified: now,
            changeFrequency: "weekly" as const,
            priority: 0.7,
          },
        ]
      : []),
    ...(await characterEntries(SITE_URL)),
    { url: `${SITE_URL}/rules`, lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    { url: `${SITE_URL}/rating`, lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    { url: `${SITE_URL}/faq`, lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    ...(HAS_KOFI
      ? [
          {
            url: `${SITE_URL}/supporters`,
            lastModified: now,
            changeFrequency: "weekly" as const,
            priority: 0.4,
          },
        ]
      : []),
    { url: `${SITE_URL}/privacy`, lastModified: now, changeFrequency: "yearly", priority: 0.3 },
    { url: `${SITE_URL}/terms`, lastModified: now, changeFrequency: "yearly", priority: 0.3 },
  ];
}
