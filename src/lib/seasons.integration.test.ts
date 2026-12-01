import { describe, it, expect, vi, beforeEach } from "vitest";
import { prisma } from "@/lib/db";
import * as discordBot from "@/lib/discord-bot";
import { MatchStatus, RatingAlgorithm } from "@/generated/prisma/enums";
import {
  getActiveSeason,
  getPlayerSeasonAchievements,
  getSeasonStandings,
  getSeasonEndsAt,
  endActiveSeasonAndStartNext,
  endActiveSeasonIfDue,
  launchPreSeasonIfDue,
  addMonths,
  nextSeasonEndAt,
  PRE_SEASON_NAME,
  PRE_SEASON_STARTS_AT,
  PRE_SEASON_EXPECTED_END_AT,
  setActiveSeasonAlgorithm,
  RESTART_ROLLOVER_AT,
  isRolloverHeld,
  HELD_ROLLOVER_NEXT_END_AT,
} from "@/lib/seasons";
import { isQueueClosed } from "@/lib/lobby";
import { createTestUser } from "@/test/factories";
import { isCancelSuspendThreshold } from "@/lib/account";

// seasons.ts hands the rollover announcement to after() and sends it through
// sendDiscordDMsSequentially. Run the callback inline so the send is
// observable, and stub the transport so tests don't wait on its per-recipient
// delay.
vi.mock("next/server", () => ({ after: (callback: () => unknown) => void callback() }));

beforeEach(() => {
  // mockReset (not just mockResolvedValue) so calls don't accumulate across the
  // tests that trigger a rollover before this one.
  vi.spyOn(discordBot, "sendDiscordDMsSequentially").mockReset().mockResolvedValue(discordBot.emptyDMTally());
});

async function createTestMatch(status: MatchStatus, confirmedAt: Date | null = null) {
  const player1 = await createTestUser();
  const player2 = await createTestUser();
  return prisma.ratingMatch.create({
    data: {
      player1Id: player1.id,
      player2Id: player2.id,
      status,
      confirmedAt,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
}

const before = new Date(PRE_SEASON_STARTS_AT.getTime() - 60_000);
const after = new Date(PRE_SEASON_STARTS_AT.getTime() + 60_000);

describe("addMonths", () => {
  it("keeps the day-of-month and time of day", () => {
    expect(addMonths(new Date("2026-07-25T22:00:00Z"), 2).toISOString()).toBe("2026-09-25T22:00:00.000Z");
  });

  it("clamps to the target month's last day instead of overflowing", () => {
    // Jan 31 + 1 month → Feb 28 (2026 isn't a leap year), not March 3.
    expect(addMonths(new Date("2026-01-31T12:00:00Z"), 1).toISOString()).toBe("2026-02-28T12:00:00.000Z");
    // Dec 31 + 2 months → Feb 28, 2027.
    expect(addMonths(new Date("2026-12-31T12:00:00Z"), 2).toISOString()).toBe("2027-02-28T12:00:00.000Z");
  });
});

describe("nextSeasonEndAt", () => {
  it("pins the next end to 8pm ET on the 25th, two months on", () => {
    // Season 1's rollover (~3:13pm ET on Sept 25, 2026, EDT) → Nov 25, 2026 at
    // 8pm EST (UTC-5) == 2026-11-26T01:00:00Z.
    expect(nextSeasonEndAt(new Date("2026-09-25T19:13:00Z")).toISOString()).toBe("2026-11-26T01:00:00.000Z");
  });

  it("stays at 8pm ET across the EST/EDT switch", () => {
    // Nov 25, 2026 (EST) → Jan 25, 2027 at 8pm EST == 2027-01-26T01:00:00Z.
    expect(nextSeasonEndAt(new Date("2026-11-26T01:00:00Z")).toISOString()).toBe("2027-01-26T01:00:00.000Z");
    // Jan 25, 2027 (EST) → Mar 25, 2027 at 8pm EDT (UTC-4) == 2027-03-26T00:00:00Z.
    expect(nextSeasonEndAt(new Date("2027-01-26T01:00:00Z")).toISOString()).toBe("2027-03-26T00:00:00.000Z");
  });
});

describe("launchPreSeasonIfDue", () => {
  it("does nothing before the launch moment", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const launched = await launchPreSeasonIfDue(before);
    expect(launched).toBe(false);
  });

  it("closes out the pre-launch season and resets ratings on first tick after launch", async () => {
    const testSeason = await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const player = await createTestUser({ rating: 1820, gamesPlayed: 15 });
    await prisma.ratingMatch.create({
      data: {
        player1Id: player.id,
        player2Id: (await createTestUser()).id,
        status: "CONFIRMED",
        confirmedAt: before,
        expiresAt: before,
        seasonId: testSeason.id,
      },
    });

    const launched = await launchPreSeasonIfDue(after);
    expect(launched).toBe(true);

    const closedSeason = await prisma.season.findUniqueOrThrow({ where: { id: testSeason.id } });
    expect(closedSeason.endsAt).not.toBeNull();

    const active = await getActiveSeason();
    expect(active?.name).toBe("Preseason");
    expect(active?.id).not.toBe(testSeason.id);
    expect(active!.startsAt.getTime()).toBeGreaterThanOrEqual(PRE_SEASON_STARTS_AT.getTime());
    expect(active!.scheduledEndAt?.getTime()).toBe(PRE_SEASON_EXPECTED_END_AT.getTime());

    const resetPlayer = await prisma.user.findUniqueOrThrow({ where: { id: player.id } });
    expect(resetPlayer.rating).toBe(1500);
    expect(resetPlayer.gamesPlayed).toBe(0);
  });

  it("is idempotent — a second tick after launch does not reset again", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    await launchPreSeasonIfDue(after);

    const player = await createTestUser({ rating: 1650, gamesPlayed: 8 });
    const secondTick = await launchPreSeasonIfDue(new Date(after.getTime() + 5 * 60_000));
    expect(secondTick).toBe(false);

    const untouched = await prisma.user.findUniqueOrThrow({ where: { id: player.id } });
    expect(untouched.rating).toBe(1650);
    expect(untouched.gamesPlayed).toBe(8);
  });

  it("schedules the preseason to roll over on its own at PRE_SEASON_EXPECTED_END_AT", async () => {
    await prisma.season.create({ data: { name: "Season 0", startsAt: before } });

    await launchPreSeasonIfDue(after);

    const preseason = await getActiveSeason();
    expect(preseason?.name).toBe(PRE_SEASON_NAME);
    expect(preseason?.scheduledEndAt?.getTime()).toBe(PRE_SEASON_EXPECTED_END_AT.getTime());

    // The finalize cron's check rolls it over on the first tick past the end.
    const rolledOver = await endActiveSeasonIfDue(new Date(PRE_SEASON_EXPECTED_END_AT.getTime() + 60_000));
    expect(rolledOver).toBe(true);
    expect((await getActiveSeason())?.name).toBe("Season 1");
  });

  it("creates Preseason outright if no season exists yet when launch time passes", async () => {
    const launched = await launchPreSeasonIfDue(after);
    expect(launched).toBe(true);
    const active = await getActiveSeason();
    expect(active?.name).toBe("Preseason");
    expect(active?.scheduledEndAt?.getTime()).toBe(PRE_SEASON_EXPECTED_END_AT.getTime());
  });
});

describe("getPlayerSeasonAchievements", () => {
  it("surfaces top-3 finishes as achieved, medal-labeled entries, most recent season first", async () => {
    const player = await createTestUser();
    const season1 = await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const season2 = await prisma.season.create({ data: { name: "Season 2", startsAt: after } });
    await prisma.seasonStanding.create({
      data: { seasonId: season1.id, userId: player.id, finalRating: 1820, gamesPlayed: 40, rank: 3 },
    });
    await prisma.seasonStanding.create({
      data: { seasonId: season2.id, userId: player.id, finalRating: 1950, gamesPlayed: 30, rank: 1 },
    });

    const achievements = await getPlayerSeasonAchievements(player.id);

    expect(achievements).toHaveLength(2);
    expect(achievements.every((a) => a.achieved)).toBe(true);
    expect(achievements[0].label).toBe("🥇 Season 2 Champion");
    expect(achievements[1].label).toBe("🥉 Season 1 3rd Place");
  });

  it("excludes finishes outside the top 3 for a normal season", async () => {
    const player = await createTestUser();
    const season = await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    await prisma.seasonStanding.create({
      data: { seasonId: season.id, userId: player.id, finalRating: 1600, gamesPlayed: 20, rank: 4 },
    });

    const achievements = await getPlayerSeasonAchievements(player.id);
    expect(achievements).toHaveLength(0);
  });

  it("still awards a Preseason Participant badge outside the top 3, unlike a normal season", async () => {
    const player = await createTestUser();
    const preseason = await prisma.season.create({ data: { name: PRE_SEASON_NAME, startsAt: before } });
    await prisma.seasonStanding.create({
      data: { seasonId: preseason.id, userId: player.id, finalRating: 1550, gamesPlayed: 20, rank: 47 },
    });

    const achievements = await getPlayerSeasonAchievements(player.id);
    expect(achievements).toHaveLength(1);
    expect(achievements[0].label).toBe("Preseason Participant");
  });

  it("awards both the medal and the Preseason Participant badge for a top-3 preseason finish", async () => {
    const player = await createTestUser();
    const preseason = await prisma.season.create({ data: { name: PRE_SEASON_NAME, startsAt: before } });
    await prisma.seasonStanding.create({
      data: { seasonId: preseason.id, userId: player.id, finalRating: 2000, gamesPlayed: 60, rank: 1 },
    });

    const achievements = await getPlayerSeasonAchievements(player.id);
    expect(achievements).toHaveLength(2);
    expect(achievements.map((a) => a.label).sort()).toEqual(["Preseason Participant", "🥇 Preseason Champion"].sort());
  });

  it("returns an empty list for a player with no season standings", async () => {
    const player = await createTestUser();
    const achievements = await getPlayerSeasonAchievements(player.id);
    expect(achievements).toHaveLength(0);
  });
});

// Shared by the getSeasonStandings cases below: a season with five ranked
// players, ranked 1..5 in rating order.
async function createSeasonWithStandings() {
  const season = await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
  const players = await Promise.all(Array.from({ length: 5 }, () => createTestUser()));
  await prisma.seasonStanding.createMany({
    data: players.map((p, i) => ({
      seasonId: season.id,
      userId: p.id,
      finalRating: 2000 - i * 25,
      gamesPlayed: 40 - i,
      rank: i + 1,
    })),
  });
  return { season, players };
}

describe("getSeasonStandings", () => {
  it("returns rank-ordered rows and the full count for just one page", async () => {
    const { season, players } = await createSeasonWithStandings();

    const { standings, totalCount } = await getSeasonStandings(season.id, { skip: 0, take: 2 });

    expect(totalCount).toBe(5);
    expect(standings.map((s) => s.rank)).toEqual([1, 2]);
    expect(standings[0].user.username).toBe(players[0].username);
  });

  it("pages past the first page without dropping or duplicating a row", async () => {
    const { season } = await createSeasonWithStandings();

    const { standings, totalCount } = await getSeasonStandings(season.id, { skip: 2, take: 2 });

    expect(totalCount).toBe(5);
    expect(standings.map((s) => s.rank)).toEqual([3, 4]);
  });

  it("returns every row when no pagination is given", async () => {
    const { season } = await createSeasonWithStandings();

    const { standings, totalCount } = await getSeasonStandings(season.id);

    expect(totalCount).toBe(5);
    expect(standings).toHaveLength(5);
  });

  it("scopes both the count and the rows to the requested season", async () => {
    const { players } = await createSeasonWithStandings();
    const other = await prisma.season.create({ data: { name: "Season 2", startsAt: after } });
    const otherPlayer = await createTestUser();
    await prisma.seasonStanding.create({
      data: { seasonId: other.id, userId: otherPlayer.id, finalRating: 1700, gamesPlayed: 15, rank: 1 },
    });

    const { standings, totalCount } = await getSeasonStandings(other.id);

    expect(totalCount).toBe(1);
    expect(standings).toHaveLength(1);
    expect(standings[0].user.id).toBe(otherPlayer.id);
    expect(players.some((p) => p.id === standings[0].user.id)).toBe(false);
  });
});

describe("getSeasonEndsAt", () => {
  it("prefers endsAt once a season is actually over", () => {
    const endsAt = new Date("2026-01-01");
    const scheduledEndAt = new Date("2026-06-01");
    expect(getSeasonEndsAt({ endsAt, scheduledEndAt })).toBe(endsAt);
  });

  it("falls back to scheduledEndAt for a still-active season", () => {
    const scheduledEndAt = new Date("2026-06-01");
    expect(getSeasonEndsAt({ endsAt: null, scheduledEndAt })).toBe(scheduledEndAt);
  });

  it("is null for a manual-only season", () => {
    expect(getSeasonEndsAt({ endsAt: null, scheduledEndAt: null })).toBeNull();
  });
});

describe("endActiveSeasonAndStartNext", () => {
  it("cancels every unresolved match and announces the new season to last season's players", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const player = await createTestUser({ gamesPlayed: 20 });

    const pending = await createTestMatch(MatchStatus.PENDING_REPORT);
    const reported = await createTestMatch(MatchStatus.REPORTED);
    const disputed = await createTestMatch(MatchStatus.DISPUTED);
    const confirmed = await createTestMatch(MatchStatus.CONFIRMED, new Date());
    const alreadyCancelled = await createTestMatch(MatchStatus.CANCELLED);

    await endActiveSeasonAndStartNext("Season 2", after);

    const statuses = await prisma.ratingMatch.findMany({
      where: { id: { in: [pending.id, reported.id, disputed.id, confirmed.id, alreadyCancelled.id] } },
      select: { id: true, status: true },
    });
    const byId = new Map(statuses.map((m) => [m.id, m.status]));
    expect(byId.get(pending.id)).toBe("CANCELLED");
    expect(byId.get(reported.id)).toBe("CANCELLED");
    expect(byId.get(disputed.id)).toBe("CANCELLED");
    expect(byId.get(confirmed.id)).toBe("CONFIRMED"); // untouched — already settled
    expect(byId.get(alreadyCancelled.id)).toBe("CANCELLED"); // untouched, was already terminal

    // One global announcement to everyone who played last season — only `player`
    // here, since the match helpers' users never played a game. The in-flight
    // cancellations above are covered by its note rather than DMed individually.
    const dmSpy = vi.mocked(discordBot.sendDiscordDMsSequentially);
    expect(dmSpy).toHaveBeenCalledTimes(1);
    const [recipients, message] = dmSpy.mock.calls[0];
    expect(recipients.map((r) => r.discordId)).toEqual([player.discordId]);
    expect(message).toContain("Season 2");
    expect(message).toMatch(/new season has started/i);
  });

  it("schedules the next season 2 months out by default", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });

    await endActiveSeasonAndStartNext("Season 2", after);

    const active = await getActiveSeason();
    expect(active?.name).toBe("Season 2");
    expect(active?.scheduledEndAt?.getTime()).toBe(nextSeasonEndAt(after).getTime());
  });

  it("uses an explicit scheduledEndAt when given one, and leaves the next season manual-only when passed null", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const nextEnd = new Date(after.getTime() + 30 * 24 * 60 * 60 * 1000);

    await endActiveSeasonAndStartNext("Season 2", after, nextEnd);
    expect((await getActiveSeason())?.scheduledEndAt?.getTime()).toBe(nextEnd.getTime());

    await endActiveSeasonAndStartNext("Season 3", after, null);
    const manualOnly = await getActiveSeason();
    expect(manualOnly?.name).toBe("Season 3");
    expect(manualOnly?.scheduledEndAt).toBeNull();
  });

  it("resets both the main and practice rating tracks for everyone", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const player = await createTestUser({
      rating: 1720,
      gamesPlayed: 12,
      practiceRating: 1380,
      practiceGamesPlayed: 5,
    });

    await endActiveSeasonAndStartNext("Season 2", after);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: player.id } });
    expect(updated.rating).toBe(1500);
    expect(updated.gamesPlayed).toBe(0);
    expect(updated.practiceRating).toBe(1500);
    expect(updated.practiceGamesPlayed).toBe(0);
  });

  it("resets cancelCount so a stale cancel total can't auto-suspend anyone in the new season", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    // Cancelled a lot but played little — the exact shape the ratio check
    // suspends on once gamesPlayed resets to 0 but cancelCount doesn't.
    const player = await createTestUser({ cancelCount: 10, gamesPlayed: 0 });

    await endActiveSeasonAndStartNext("Season 2", after);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: player.id } });
    expect(updated.cancelCount).toBe(0);
    expect(isCancelSuspendThreshold(updated.cancelCount, updated.gamesPlayed)).toBe(false);
  });
});

describe("endActiveSeasonIfDue", () => {
  it("does nothing for a season with no scheduledEndAt", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const result = await endActiveSeasonIfDue(after);
    expect(result).toBe(false);
    expect((await getActiveSeason())?.name).toBe("Season 1");
  });

  it("does nothing before the scheduled end passes", async () => {
    const scheduledEndAt = new Date(before.getTime() + 60 * 60 * 1000);
    await prisma.season.create({ data: { name: "Season 1", startsAt: before, scheduledEndAt } });
    const result = await endActiveSeasonIfDue(before);
    expect(result).toBe(false);
  });

  it("rolls over and cancels unresolved matches once the scheduled end passes", async () => {
    const scheduledEndAt = new Date(before.getTime() + 60 * 60 * 1000);
    await prisma.season.create({ data: { name: "Season 1", startsAt: before, scheduledEndAt } });
    const inFlight = await createTestMatch(MatchStatus.PENDING_REPORT);

    const dueAt = new Date(scheduledEndAt.getTime() + 60_000);
    const result = await endActiveSeasonIfDue(dueAt);
    expect(result).toBe(true);

    const active = await getActiveSeason();
    expect(active?.name).toBe("Season 2");
    expect(active?.scheduledEndAt?.getTime()).toBe(nextSeasonEndAt(dueAt).getTime());

    const cancelledMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: inFlight.id } });
    expect(cancelledMatch.status).toBe("CANCELLED");
  });

  it('numbers the season after Season 1 "Season 2" with the preseason still in the table', async () => {
    // The shape production is actually in: a finished preseason row plus the
    // numbered season that is rolling over. A plain season count would include
    // the preseason and name this one "Season 3".
    const scheduledEndAt = new Date(before.getTime() + 60 * 60 * 1000);
    await prisma.season.create({
      data: { name: PRE_SEASON_NAME, startsAt: new Date(before.getTime() - 60 * 60 * 1000), endsAt: before },
    });
    await prisma.season.create({ data: { name: "Season 1", startsAt: before, scheduledEndAt } });

    await endActiveSeasonIfDue(new Date(scheduledEndAt.getTime() + 60_000));

    const active = await getActiveSeason();
    expect(active?.name).toBe("Season 2");
  });

  it("gives the rollover the off-season held back the pinned 2.5-month end", async () => {
    // Production's shape on the restart: Season 1's announced end sits behind
    // the restart instant, and the tick that finally rolls it over fires past it.
    const scheduledEndAt = new Date(RESTART_ROLLOVER_AT.getTime() - 5 * 24 * 60 * 60 * 1000);
    await prisma.season.create({ data: { name: "Season 1", startsAt: before, scheduledEndAt } });

    const result = await endActiveSeasonIfDue(RESTART_ROLLOVER_AT);
    expect(result).toBe(true);

    const active = await getActiveSeason();
    expect(active?.scheduledEndAt?.getTime()).toBe(HELD_ROLLOVER_NEXT_END_AT.getTime());
  });

  it("keeps the standard length for a season that reaches its own end after the restart", async () => {
    // The pin must not leak into the seasons that follow: this one's announced
    // end is past the restart instant, so it takes nextSeasonEndAt as usual.
    const scheduledEndAt = new Date(RESTART_ROLLOVER_AT.getTime() + 30 * 24 * 60 * 60 * 1000);
    await prisma.season.create({ data: { name: "Season 2", startsAt: RESTART_ROLLOVER_AT, scheduledEndAt } });

    const dueAt = new Date(scheduledEndAt.getTime() + 60_000);
    await endActiveSeasonIfDue(dueAt);

    const active = await getActiveSeason();
    expect(active?.scheduledEndAt?.getTime()).toBe(nextSeasonEndAt(dueAt).getTime());
  });

  it('names the season after the preseason "Season 1", not the generic count-based default', async () => {
    const scheduledEndAt = new Date(before.getTime() + 60 * 60 * 1000);
    await prisma.season.create({ data: { name: PRE_SEASON_NAME, startsAt: before, scheduledEndAt } });

    await endActiveSeasonIfDue(new Date(scheduledEndAt.getTime() + 60_000));

    const active = await getActiveSeason();
    expect(active?.name).toBe("Season 1");
  });

  it("rolling the preseason over starts Season 1, cancels in-flight matches, and resets ratings to 1500", async () => {
    const scheduledEndAt = new Date(before.getTime() + 60 * 60 * 1000);
    await prisma.season.create({ data: { name: PRE_SEASON_NAME, startsAt: before, scheduledEndAt } });
    const player = await createTestUser({ rating: 1780, gamesPlayed: 22 });
    const pending = await createTestMatch(MatchStatus.PENDING_REPORT);
    const reported = await createTestMatch(MatchStatus.REPORTED);
    const settled = await createTestMatch(MatchStatus.CONFIRMED, new Date());

    const dueAt = new Date(scheduledEndAt.getTime() + 60_000);
    await endActiveSeasonIfDue(dueAt);

    const season1 = await getActiveSeason();
    expect(season1?.name).toBe("Season 1");
    // Season 1 keeps the every-season 2-month cadence going.
    expect(season1?.scheduledEndAt?.getTime()).toBe(nextSeasonEndAt(dueAt).getTime());

    const statuses = await prisma.ratingMatch.findMany({
      where: { id: { in: [pending.id, reported.id, settled.id] } },
      select: { id: true, status: true },
    });
    const byId = new Map(statuses.map((m) => [m.id, m.status]));
    expect(byId.get(pending.id)).toBe(MatchStatus.CANCELLED);
    expect(byId.get(reported.id)).toBe(MatchStatus.CANCELLED);
    expect(byId.get(settled.id)).toBe(MatchStatus.CONFIRMED); // already settled — left alone

    const resetPlayer = await prisma.user.findUniqueOrThrow({ where: { id: player.id } });
    expect(resetPlayer.rating).toBe(1500);
    expect(resetPlayer.gamesPlayed).toBe(0);
  });
});

describe("season rating algorithm", () => {
  it("starts the next season on Glicko-2 by default, with everyone reset to a fresh, unrated state", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    const player = await createTestUser({
      rating: 1720,
      gamesPlayed: 12,
      ratingDeviation: 80,
      ratingVolatility: 0.05,
    });

    await endActiveSeasonAndStartNext("Season 2", after);

    expect((await getActiveSeason())?.algorithm).toBe(RatingAlgorithm.GLICKO2);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: player.id } });
    expect(updated.rating).toBe(1500);
    expect(updated.ratingDeviation).toBe(350);
    expect(updated.ratingVolatility).toBeCloseTo(0.06);
  });

  it("stamps an explicitly chosen Elo algorithm instead when asked", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });

    await endActiveSeasonAndStartNext("Season 2", after, null, RatingAlgorithm.ELO);

    expect((await getActiveSeason())?.algorithm).toBe(RatingAlgorithm.ELO);
  });
});

// NEXT_SEASON_ALGORITHM only decides what a season gets at creation, so an
// instance that settles its rating system after opening a season keeps rating
// matches with the old math — invisibly. This is the way out of that, and the
// condition on it is the whole point: it must not be a way to change the math
// under ratings that already exist.
describe("setActiveSeasonAlgorithm", () => {
  it("changes the running season's algorithm while it has rated nothing", async () => {
    await prisma.season.create({
      data: { name: "Season 1", algorithm: RatingAlgorithm.ELO, startsAt: new Date("2026-01-01T00:00:00Z") },
    });

    const updated = await setActiveSeasonAlgorithm(RatingAlgorithm.SMASHMATE);

    expect(updated.algorithm).toBe(RatingAlgorithm.SMASHMATE);
    expect((await getActiveSeason())?.algorithm).toBe(RatingAlgorithm.SMASHMATE);
  });

  it("refuses once the season has rated a set, naming what it already rated", async () => {
    const season = await prisma.season.create({
      data: { name: "Season 1", algorithm: RatingAlgorithm.ELO, startsAt: new Date("2026-01-01T00:00:00Z") },
    });
    const rated = await createTestMatch(MatchStatus.CONFIRMED, new Date());
    await prisma.ratingMatch.update({ where: { id: rated.id }, data: { seasonId: season.id } });

    await expect(setActiveSeasonAlgorithm(RatingAlgorithm.SMASHMATE)).rejects.toThrow(/already rated 1 set with ELO/);

    expect((await getActiveSeason())?.algorithm).toBe(RatingAlgorithm.ELO);
  });

  it("ignores a set that an unresolved match left in the season", async () => {
    // Only CONFIRMED means "this produced ratings" — a match still waiting on
    // a report hasn't scored anything, so it must not freeze the choice.
    const season = await prisma.season.create({
      data: { name: "Season 1", algorithm: RatingAlgorithm.ELO, startsAt: new Date("2026-01-01T00:00:00Z") },
    });
    const pending = await createTestMatch(MatchStatus.PENDING_REPORT);
    await prisma.ratingMatch.update({ where: { id: pending.id }, data: { seasonId: season.id } });

    expect((await setActiveSeasonAlgorithm(RatingAlgorithm.SMASHMATE)).algorithm).toBe(RatingAlgorithm.SMASHMATE);
  });

  it("ignores a set both sides queued as practice, which moved no ladder rating", async () => {
    // Trying the queue end to end is what someone does before deciding the
    // season is set up right, and practice mode is how they do it without
    // touching the board — so it must not freeze the choice.
    const season = await prisma.season.create({
      data: { name: "Season 1", algorithm: RatingAlgorithm.ELO, startsAt: new Date("2026-01-01T00:00:00Z") },
    });
    const practice = await createTestMatch(MatchStatus.CONFIRMED, new Date());
    await prisma.ratingMatch.update({
      where: { id: practice.id },
      data: { seasonId: season.id, player1IsPracticing: true, player2IsPracticing: true },
    });

    expect((await setActiveSeasonAlgorithm(RatingAlgorithm.SMASHMATE)).algorithm).toBe(RatingAlgorithm.SMASHMATE);
  });

  it("still refuses when only one side was practicing — the other side's rating moved", async () => {
    const season = await prisma.season.create({
      data: { name: "Season 1", algorithm: RatingAlgorithm.ELO, startsAt: new Date("2026-01-01T00:00:00Z") },
    });
    const mixed = await createTestMatch(MatchStatus.CONFIRMED, new Date());
    await prisma.ratingMatch.update({
      where: { id: mixed.id },
      data: { seasonId: season.id, player1IsPracticing: true, player2IsPracticing: false },
    });

    await expect(setActiveSeasonAlgorithm(RatingAlgorithm.SMASHMATE)).rejects.toThrow(/already rated 1 set/);
  });

  it("is a no-op when the season already runs that algorithm, even once it has rated sets", async () => {
    const season = await prisma.season.create({
      data: { name: "Season 1", algorithm: RatingAlgorithm.SMASHMATE, startsAt: new Date("2026-01-01T00:00:00Z") },
    });
    const rated = await createTestMatch(MatchStatus.CONFIRMED, new Date());
    await prisma.ratingMatch.update({ where: { id: rated.id }, data: { seasonId: season.id } });

    expect((await setActiveSeasonAlgorithm(RatingAlgorithm.SMASHMATE)).algorithm).toBe(RatingAlgorithm.SMASHMATE);
  });

  it("refuses when there is no season running", async () => {
    await expect(setActiveSeasonAlgorithm(RatingAlgorithm.SMASHMATE)).rejects.toThrow(/No active season/);
  });
});

describe("isQueueClosed", () => {
  it("is closed while a due rollover has not landed, and open once it has", async () => {
    const scheduledEndAt = new Date(RESTART_ROLLOVER_AT.getTime() - 5 * 24 * 60 * 60 * 1000);
    await prisma.season.create({ data: { name: "Season 1", startsAt: before, scheduledEndAt } });

    // Past its announced end with the rollover still held: between seasons.
    expect(await isQueueClosed(RESTART_ROLLOVER_AT)).toBe(true);

    await endActiveSeasonIfDue(RESTART_ROLLOVER_AT);

    // The rollover is what reopens play — there is no second switch to remember.
    expect(await isQueueClosed(RESTART_ROLLOVER_AT)).toBe(false);
  });

  it("leaves a running season's queue open before its end passes", async () => {
    const scheduledEndAt = new Date(RESTART_ROLLOVER_AT.getTime() + 30 * 24 * 60 * 60 * 1000);
    await prisma.season.create({ data: { name: "Season 2", startsAt: RESTART_ROLLOVER_AT, scheduledEndAt } });
    expect(await isQueueClosed(RESTART_ROLLOVER_AT)).toBe(false);
  });

  it("never closes a season that has no announced end", async () => {
    await prisma.season.create({ data: { name: "Season 1", startsAt: before } });
    expect(await isQueueClosed(new Date(RESTART_ROLLOVER_AT.getTime() + 86_400_000))).toBe(false);
  });
});

describe("the 2026-12-01 restart, with production's own values", () => {
  it("rolls Season 1 into a 2.5-month Season 2 on the 8pm ET tick", async () => {
    // Season 1 as it stands in production: announced end 2026-11-26 20:00 ET,
    // unfired because the queue was shut for the off-season the same night.
    await prisma.season.create({
      data: {
        name: PRE_SEASON_NAME,
        startsAt: new Date("2026-07-25T22:06:33.008Z"),
        endsAt: new Date("2026-09-25T19:13:48.045Z"),
        scheduledEndAt: new Date("2026-09-25T18:00:00.000Z"),
        algorithm: RatingAlgorithm.ELO,
      },
    });
    await prisma.season.create({
      data: {
        name: "Season 1",
        startsAt: new Date("2026-09-25T19:13:48.045Z"),
        scheduledEndAt: new Date("2026-11-26T01:00:00.000Z"),
        algorithm: RatingAlgorithm.GLICKO2,
      },
    });

    // The finalize cron's tick, 01:00 UTC = 8pm EST (see vercel.json).
    expect(await endActiveSeasonIfDue(new Date("2026-12-02T01:00:00.000Z"))).toBe(true);

    const active = await getActiveSeason();
    expect(active?.name).toBe("Season 2");
    expect(active?.algorithm).toBe(RatingAlgorithm.GLICKO2);
    // 8pm ET on 2027-02-14, which is 75 days of season rather than the
    // standard two months' 2027-02-01.
    expect(active?.scheduledEndAt?.toISOString()).toBe("2027-02-15T01:00:00.000Z");
  });
});

describe("isRolloverHeld", () => {
  it("holds a due rollover until the announced restart, then lets it fire", () => {
    expect(isRolloverHeld(new Date(RESTART_ROLLOVER_AT.getTime() - 60_000))).toBe(true);
    expect(isRolloverHeld(RESTART_ROLLOVER_AT)).toBe(false);
  });

  it("is what gates the restart, with play following the rollover", async () => {
    const scheduledEndAt = new Date(RESTART_ROLLOVER_AT.getTime() - 5 * 24 * 60 * 60 * 1000);
    await prisma.season.create({ data: { name: "Season 1", startsAt: before, scheduledEndAt } });

    // A tick short of the restart leaves both the rollover and play held.
    const early = new Date(RESTART_ROLLOVER_AT.getTime() - 60_000);
    expect(isRolloverHeld(early)).toBe(true);
    expect(await isQueueClosed(early)).toBe(true);
  });
});
