import { describe, expect, it } from "vitest";
import robots from "./robots";

// The reason this file exists: Google's ad crawlers do not read the "*"
// group. AdsBot-Google, AdsBot-Google-Mobile and Mediapartners-Google are
// each documented with the same robots.txt note — "The global user agent
// (*) is ignored" — so a path added to the shared disallow list reaches
// them only if they are also named in a group of their own. That is one
// edit away from silently regressing, and the symptom (AdSense's crawler
// walking a sign-in wall) is invisible from inside the app.
const AD_CRAWLERS = ["AdsBot-Google", "AdsBot-Google-Mobile", "Mediapartners-Google"];

function groupFor(userAgent: string) {
  const rules = robots().rules;
  const list = Array.isArray(rules) ? rules : [rules];
  return list.find((r) => r.userAgent === userAgent);
}

function disallowList(userAgent: string): string[] {
  const disallow = groupFor(userAgent)?.disallow;
  if (disallow === undefined) return [];
  return Array.isArray(disallow) ? disallow : [disallow];
}

describe("robots.txt", () => {
  it("disallows the sign-in walls and non-public paths for the default group", () => {
    expect(disallowList("*")).toEqual(["/admin", "/api/", "/settings", "/analytics", "/join-discord"]);
  });

  it("names every ad crawler in its own group, since they ignore the default one", () => {
    for (const crawler of AD_CRAWLERS) {
      expect(groupFor(crawler), `${crawler} has no group of its own`).toBeDefined();
    }
  });

  it("gives each ad crawler everything the default group is denied", () => {
    for (const crawler of AD_CRAWLERS) {
      for (const path of disallowList("*")) {
        expect(disallowList(crawler), `${crawler} is missing ${path}`).toContain(path);
      }
    }
  });

  // The profiles are the whole point of naming these crawlers separately:
  // ~6,600 templated stat pages against about forty pages with prose, and
  // robots.txt is the only thing that keeps an AdSense review from fetching
  // them (noindex is a Search directive, and AdSense reviews every page).
  // The "*" group deliberately still allows them — a page blocked here can
  // never be read for the noindex that takes it out of Search.
  it("keeps the ad crawlers out of the templated profile pages", () => {
    for (const crawler of AD_CRAWLERS) {
      expect(disallowList(crawler), `${crawler} can still crawl profiles`).toContain("/players/");
    }
    expect(disallowList("*"), 'the "*" group should still reach profiles').not.toContain("/players/");
  });

  it("still lets the ad crawlers reach everything else", () => {
    for (const crawler of AD_CRAWLERS) {
      expect(groupFor(crawler)?.allow).toBe("/");
    }
  });

  // Same trade as the profiles, for the same measured reason: the week
  // reports are 71.7% word-for-word identical to one another, so an AdSense
  // review walking them reads one page 22 times. The trailing slash is what
  // keeps the /reports index — a real page — out of the disallow.
  it("keeps the ad crawlers out of the templated week reports", () => {
    for (const crawler of AD_CRAWLERS) {
      expect(disallowList(crawler), `${crawler} can still crawl week reports`).toContain("/reports/");
      expect(disallowList(crawler), `${crawler} is blocked from the reports index`).not.toContain("/reports");
    }
    expect(disallowList("*"), 'the "*" group should still reach week reports').not.toContain("/reports/");
  });

  // /lobby explains the ranked queue to a signed-out visitor, so it is a
  // page worth indexing; ads are still kept off it, which is a separate list.
  it("leaves /lobby crawlable", () => {
    for (const userAgent of ["*", ...AD_CRAWLERS]) {
      expect(disallowList(userAgent), `${userAgent} is blocked from /lobby`).not.toContain("/lobby");
    }
  });

  it("keeps the SEO-tool crawlers blocked outright", () => {
    for (const crawler of ["AhrefsBot", "SemrushBot", "SiteAuditBot", "MJ12bot", "DotBot", "BLEXBot"]) {
      expect(disallowList(crawler)).toEqual(["/"]);
    }
  });

  it("points at the origin actually serving the file", () => {
    expect(robots().sitemap).toBe(
      `${process.env.SITE_URL?.replace(/\/+$/, "") ?? "http://localhost:3000"}/sitemap.xml`,
    );
  });
});
