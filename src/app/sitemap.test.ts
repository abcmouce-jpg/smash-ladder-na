import { describe, expect, it, vi } from "vitest";

// The sitemap reads guides out of the database; this test is about which URLs
// the file advertises, not about the data, so that read is stubbed with the
// smallest shape the module actually consumes.
vi.mock("@/lib/db", () => ({
  prisma: {
    characterGuide: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/site-url", () => ({ siteOrigin: () => "https://nasmashmate.com" }));

import { prisma } from "@/lib/db";
import sitemap from "./sitemap";

const guideQuery = () => {
  const findMany = prisma.characterGuide.findMany as unknown as { mock: { calls: [Record<string, unknown>][] } };
  return findMany.mock.calls.at(-1)?.[0];
};

const paths = async () => {
  const entries = await sitemap();
  return entries.map((entry) => entry.url.replace("https://nasmashmate.com", "") || "/");
};

describe("sitemap", () => {
  // The regression this pins: /characters was a 307 to /stats?tab=characters
  // and was left out of the sitemap, while the per-fighter pages it should
  // have indexed were listed. Nothing on the site linked to any of them, so
  // the fighter write-ups were reachable only by reading this file. If the
  // index drops out again the pages go back to being orphans.
  it("advertises the fighter index", async () => {
    expect(await paths()).toContain("/characters");
  });

  it("lists the index before the fighter pages it indexes", async () => {
    const list = await paths();
    const index = list.indexOf("/characters");
    const fighters = list.filter((path) => path.startsWith("/characters/"));
    for (const fighter of fighters) {
      expect(index).toBeLessThan(list.indexOf(fighter));
    }
  });

  it("still lists the pages that carry prose", async () => {
    const list = await paths();
    for (const path of ["/", "/about", "/rules", "/rating", "/faq", "/notes", "/reports"]) {
      expect(list).toContain(path);
    }
  });

  // Profiles are deliberately absent — see the comment at the top of
  // sitemap.ts. They stay crawlable from the leaderboard either way.
  it("does not advertise player profiles", async () => {
    expect((await paths()).some((path) => path.startsWith("/players/"))).toBe(false);
  });

  // The individual week reports are 71.7% word-for-word identical to each
  // other (measured 2026-12-21 — see the comment in sitemap.ts), so they are
  // the same templated shape as the profiles above and are no longer
  // advertised. The index that links to them still is.
  it("advertises the reports index but not the individual weeks", async () => {
    const list = await paths();
    expect(list).toContain("/reports");
    expect(list.some((path) => /^\/reports\/\d/.test(path))).toBe(false);
  });

  // A guide the community voted below zero should not be what pushes a
  // fighter page over PUBLISHABLE_GUIDE_CHARS and into the sitemap. The sum
  // is computed from whatever this query returns, so the filter has to be in
  // the query for the exclusion to mean anything.
  it("counts only guides the community has not voted down", async () => {
    await sitemap();
    expect(guideQuery()).toMatchObject({ where: { hiddenAt: null, score: { gte: 0 } } });
  });
});
