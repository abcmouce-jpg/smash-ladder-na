import type { MetadataRoute } from "next";
import { prisma } from "@/lib/db";
import { siteOrigin } from "@/lib/site-url";
import { PUBLISHES_SPANISH, HAS_KOFI, HAS_COMMUNITY_GUIDES } from "@/lib/site";
import { characterPageTarget, characterSlug, type SmashCharacter } from "@/lib/characters";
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
  // Downvoted write-ups are excluded, not just hidden ones. A guide the
  // community voted below zero is one they rejected; counting its length
  // toward PUBLISHABLE_GUIDE_CHARS lets rejected text be the reason a page
  // gets advertised to a crawler.
  //
  // Replayed against production on 2026-12-21, this drops exactly one page of
  // the 24: Ganondorf, whose only guide sat at -6, ran 471 characters, and so
  // cleared the 400-char line by itself — its visible half trails off into
  // keyboard mash. Samus was the other candidate and survives, which is worth
  // recording because it is not obvious: its own guides are -15 (87 chars),
  // -14 (14 chars) and +4 (307 chars), which is 307 on its own, but the sum
  // here is per echo group and Dark Samus contributes a 233-char guide at 0,
  // so the group clears the line at 540 on two guides nobody voted down. The
  // other 22 were never carried by their downvoted half.
  //
  // The guides themselves still render on /characters and on the fighter's
  // page — this is about what gets advertised, not what exists.
  const written = await prisma.characterGuide.findMany({
    where: { hiddenAt: null, score: { gte: 0 } },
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

// The individual weekly reports used to be listed here, defended on the
// grounds that a week report is "a few hundred words of prose over four
// tables of numbers that exist nowhere else" and that one per week is not
// one per account. The first half of that turned out to be false. Measured
// 2026-12-21 by diffing the rendered text of /reports/2026-12-07 against
// /reports/2026-11-30 word by word: 352 of 488 tokens are identical in the
// same order, 71.7% of the longer page, and the 22 reports then in this file
// all landed between 328 and 338 words but one. The prose is a template; only
// the numbers and names change. That is the same "auto-generated page" shape
// as the profiles above, and it was 22 of the 63 URLs this file advertised —
// 35% of what an AdSense review was being invited to read, after the profiles
// had already been pulled for the identical reason.
//
// The index at /reports stays listed, the individual weeks stay linked from
// it, stay crawlable for Search, and stay indexed if they already are. Only
// the invitation goes away. Restore reportEntries from git history along with
// weekIdFor/weeksWithSets if the trade ever looks wrong.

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
