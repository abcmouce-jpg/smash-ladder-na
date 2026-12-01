import { describe, it, expect } from "vitest";
import { prisma } from "@/lib/db";
import {
  getCareerStats,
  getCharacterUsage,
  getCurrentMatchForUser,
  getCurrentStreak,
  getHeadToHead,
  getHiddenRatingMatchIds,
  getPlayerMatchCount,
  getPlayerMatchHistory,
  getPlayerProfile,
  getRatingChartPoints,
  getSeasonStats,
  getTopCharacters,
  getTopRivals,
  isCurrentlyInMatch,
} from "@/lib/players";
import { MatchMode, MatchStatus } from "@/generated/prisma/enums";
import { DELETED_USERNAME } from "@/lib/account";
import { PROVISIONAL_GAMES_THRESHOLD } from "@/lib/rank-tier";
import { createTestUser } from "@/test/factories";

async function createConfirmedMatch(
  p1: string,
  p2: string,
  options: { reportedWinnerId?: string; player1IsPracticing?: boolean; player2IsPracticing?: boolean } = {},
) {
  return prisma.ratingMatch.create({
    data: {
      player1Id: p1,
      player2Id: p2,
      status: MatchStatus.CONFIRMED,
      expiresAt: new Date(),
      reportedWinnerId: options.reportedWinnerId,
      player1IsPracticing: options.player1IsPracticing ?? false,
      player2IsPracticing: options.player2IsPracticing ?? false,
    },
  });
}

async function createPendingMatch(p1: string, p2: string) {
  return prisma.ratingMatch.create({
    data: {
      player1Id: p1,
      player2Id: p2,
      status: MatchStatus.PENDING_REPORT,
      expiresAt: new Date(),
    },
  });
}

async function createGame(
  matchId: string,
  gameNumber: number,
  actorAId: string,
  actorACharacter: string | null,
  actorBId: string,
  actorBCharacter: string | null,
  winnerId: string | null,
  stage?: string | null,
  movesets?: { actorA?: string | null; actorB?: string | null },
) {
  return prisma.matchGame.create({
    data: {
      matchId,
      gameNumber,
      actorAId,
      actorAStrikes: 1,
      actorACharacter,
      actorAMoveset: movesets?.actorA ?? null,
      actorBId,
      actorBStrikes: 2,
      actorBCharacter,
      actorBMoveset: movesets?.actorB ?? null,
      winnerId,
      finalStage: stage ?? null,
    },
  });
}

describe("isCurrentlyInMatch", () => {
  it("is true while a match is pending report", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    await createPendingMatch(p1.id, p2.id);

    expect(await isCurrentlyInMatch(p1.id)).toBe(true);
    expect(await isCurrentlyInMatch(p2.id)).toBe(true);
  });

  it("is false once the match is confirmed", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    await createConfirmedMatch(p1.id, p2.id);

    expect(await isCurrentlyInMatch(p1.id)).toBe(false);
  });

  it("is false for a player with no matches at all", async () => {
    const player = await createTestUser();
    expect(await isCurrentlyInMatch(player.id)).toBe(false);
  });
});

describe("getCurrentMatchForUser", () => {
  it("returns the active match with the opponent and games", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createPendingMatch(p1.id, p2.id);
    await createGame(match.id, 1, p1.id, "Mario", p2.id, null, null);

    const current = await getCurrentMatchForUser(p1.id);
    expect(current).not.toBeNull();
    expect(current!.player2Id).toBe(p2.id);
    expect(current!.player2.username).toBe(p2.username);
    expect(current!.games).toHaveLength(1);
    expect(current!.games[0].actorACharacter).toBe("Mario");
    expect(current!.games[0].actorBCharacter).toBeNull();
  });

  it("returns null once the match is confirmed", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    await createConfirmedMatch(p1.id, p2.id, { reportedWinnerId: p1.id });

    expect(await getCurrentMatchForUser(p1.id)).toBeNull();
  });

  it("returns null for a player with no active match", async () => {
    const player = await createTestUser();
    expect(await getCurrentMatchForUser(player.id)).toBeNull();
  });
});

describe("getTopCharacters", () => {
  it("returns an empty array when the player has no qualifying games", async () => {
    const player = await createTestUser();
    expect(await getTopCharacters(player.id)).toEqual([]);
  });

  it("returns a single character when only one was played", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);

    expect(await getTopCharacters(player.id)).toEqual(["Terry"]);
  });

  it("ranks characters by descending game count", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 2, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 3, player.id, "Cloud", opponent.id, "Ken", player.id);

    expect(await getTopCharacters(player.id)).toEqual(["Terry", "Cloud"]);
  });

  it("breaks ties alphabetically", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Cloud", opponent.id, "Ken", player.id);
    await createGame(match.id, 2, player.id, "Bowser", opponent.id, "Ken", player.id);

    expect(await getTopCharacters(player.id)).toEqual(["Bowser", "Cloud"]);
  });

  it("excludes games from matches that aren't confirmed", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createPendingMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);

    expect(await getTopCharacters(player.id)).toEqual([]);
  });

  it("excludes games with no winner (disputed/void)", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", null);

    expect(await getTopCharacters(player.id)).toEqual([]);
  });

  it("respects the limit parameter", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 2, player.id, "Cloud", opponent.id, "Ken", player.id);
    await createGame(match.id, 3, player.id, "Bowser", opponent.id, "Ken", player.id);

    expect(await getTopCharacters(player.id, 2)).toHaveLength(2);
  });

  it("uses actorBCharacter when the player is recorded on the B side", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(opponent.id, player.id);
    await createGame(match.id, 1, opponent.id, "Ken", player.id, "Terry", player.id);

    expect(await getTopCharacters(player.id)).toEqual(["Terry"]);
  });
});

describe("getCharacterUsage", () => {
  it("returns an empty array when the player has no qualifying games", async () => {
    const player = await createTestUser();
    expect(await getCharacterUsage(player.id)).toEqual([]);
  });

  it("computes games, wins, losses, win rate, and usage percent per character", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    // Terry: 2 games, 1 win. Cloud: 2 games, 2 wins. Total: 4 games.
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 2, player.id, "Terry", opponent.id, "Ken", opponent.id);
    await createGame(match.id, 3, player.id, "Cloud", opponent.id, "Ken", player.id);
    await createGame(match.id, 4, player.id, "Cloud", opponent.id, "Ken", player.id);

    expect(await getCharacterUsage(player.id)).toEqual([
      { character: "Cloud", games: 2, wins: 2, losses: 0, winRate: 100, usagePercent: 50 },
      { character: "Terry", games: 2, wins: 1, losses: 1, winRate: 50, usagePercent: 50 },
    ]);
  });

  it("orders by games played descending, ties broken alphabetically", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 2, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 3, player.id, "Cloud", opponent.id, "Ken", player.id);
    await createGame(match.id, 4, player.id, "Bowser", opponent.id, "Ken", player.id);

    const usage = await getCharacterUsage(player.id);
    expect(usage.map((u) => u.character)).toEqual(["Terry", "Bowser", "Cloud"]);
  });

  it("excludes games from matches that aren't confirmed", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createPendingMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);

    expect(await getCharacterUsage(player.id)).toEqual([]);
  });

  it("excludes games with no winner (disputed/void)", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", null);

    expect(await getCharacterUsage(player.id)).toEqual([]);
  });

  it("excludes games from a match where the player's own side was practicing", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id, { player1IsPracticing: true });
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);

    expect(await getCharacterUsage(player.id)).toEqual([]);
  });

  it("still counts a match for the opponent when only the player's side was practicing", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id, { player1IsPracticing: true });
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", opponent.id);

    expect(await getCharacterUsage(opponent.id)).toEqual([
      { character: "Ken", games: 1, wins: 1, losses: 0, winRate: 100, usagePercent: 100 },
    ]);
  });
});

describe("getCareerStats", () => {
  it("counts wins and losses from confirmed matches", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(player.id, opponent.id, { reportedWinnerId: player.id });
    await createConfirmedMatch(opponent.id, player.id, { reportedWinnerId: opponent.id });

    const stats = await getCareerStats(player.id);
    expect(stats.totalWins).toBe(1);
    expect(stats.totalLosses).toBe(1);
  });

  it("excludes a match from the player's own record when their side was practicing", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player1IsPracticing: true,
    });

    const stats = await getCareerStats(player.id);
    expect(stats.totalWins).toBe(0);
    expect(stats.totalLosses).toBe(0);
  });

  it("still counts the match for the non-practicing opponent", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: opponent.id,
      player1IsPracticing: true,
    });

    const stats = await getCareerStats(opponent.id);
    expect(stats.totalWins).toBe(1);
    expect(stats.totalLosses).toBe(0);
  });

  async function createConfirmedMatchAt(p1: string, p2: string, reportedWinnerId: string, confirmedAt: Date) {
    return prisma.ratingMatch.create({
      data: {
        player1Id: p1,
        player2Id: p2,
        status: MatchStatus.CONFIRMED,
        expiresAt: new Date(),
        reportedWinnerId,
        confirmedAt,
      },
    });
  }

  it("finds the longest win streak across the player's whole history, not just the current one", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();
    // W W W L W W (in order) -> longest streak is 3, current streak is 2.
    const results = [true, true, true, false, true, true];
    for (let i = 0; i < results.length; i++) {
      await createConfirmedMatchAt(
        player.id,
        opponent.id,
        results[i] ? player.id : opponent.id,
        new Date(base + i * 1000),
      );
    }

    const stats = await getCareerStats(player.id);
    expect(stats.bestWinStreak).toBe(3);
  });

  it("is 0 for a player with no wins", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatchAt(player.id, opponent.id, opponent.id, new Date());

    const stats = await getCareerStats(player.id);
    expect(stats.bestWinStreak).toBe(0);
  });

  it("excludes practice matches from the streak", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();
    await createConfirmedMatchAt(player.id, opponent.id, player.id, new Date(base));
    await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player1IsPracticing: true,
    });
    await createConfirmedMatchAt(player.id, opponent.id, player.id, new Date(base + 1000));

    const stats = await getCareerStats(player.id);
    // Only the two non-practice wins should count toward the streak.
    expect(stats.bestWinStreak).toBe(2);
  });
});

describe("getSeasonStats", () => {
  async function createSeason(name: string, endsAt: Date | null) {
    return prisma.season.create({ data: { name, endsAt } });
  }

  async function createConfirmedMatchInSeason(
    p1: string,
    p2: string,
    seasonId: string,
    reportedWinnerId: string,
    confirmedAt: Date,
    options: { player1IsPracticing?: boolean } = {},
  ) {
    return prisma.ratingMatch.create({
      data: {
        player1Id: p1,
        player2Id: p2,
        seasonId,
        status: MatchStatus.CONFIRMED,
        expiresAt: new Date(),
        reportedWinnerId,
        confirmedAt,
        player1IsPracticing: options.player1IsPracticing ?? false,
      },
    });
  }

  it("counts wins and losses from the active season's confirmed matches only", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const active = await createSeason("Season 1", null);
    const past = await createSeason("Season 0", new Date());

    await createConfirmedMatchInSeason(player.id, opponent.id, active.id, player.id, new Date());
    await createConfirmedMatchInSeason(opponent.id, player.id, active.id, opponent.id, new Date());
    // A match from an ended season must not count toward the current season.
    await createConfirmedMatchInSeason(player.id, opponent.id, past.id, player.id, new Date());

    const stats = await getSeasonStats(player.id);
    expect(stats?.seasonName).toBe("Season 1");
    expect(stats?.totalWins).toBe(1);
    expect(stats?.totalLosses).toBe(1);
    expect(stats?.setsPlayed).toBe(2);
  });

  it("peaks at the highest rating reached within the active season", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const active = await createSeason("Season 1", null);
    const past = await createSeason("Season 0", new Date());

    const activeMatch = await createConfirmedMatchInSeason(player.id, opponent.id, active.id, player.id, new Date());
    const pastMatch = await createConfirmedMatchInSeason(player.id, opponent.id, past.id, player.id, new Date());
    await prisma.ratingHistory.create({
      data: { userId: player.id, matchId: activeMatch.id, ratingBefore: 1500, ratingAfter: 1530, delta: 30 },
    });
    await prisma.ratingHistory.create({
      data: { userId: player.id, matchId: activeMatch.id, ratingBefore: 1530, ratingAfter: 1510, delta: -20 },
    });
    // Higher rating reached in an ended season must not count.
    await prisma.ratingHistory.create({
      data: { userId: player.id, matchId: pastMatch.id, ratingBefore: 1500, ratingAfter: 1600, delta: 100 },
    });

    const stats = await getSeasonStats(player.id);
    expect(stats?.peakRating).toBe(1530);
  });

  it("is null for peak rating when the player has no matches this season", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const active = await createSeason("Season 1", null);
    await createConfirmedMatchInSeason(player.id, opponent.id, active.id, opponent.id, new Date());

    const stats = await getSeasonStats(player.id);
    expect(stats?.peakRating).toBeNull();
  });

  it("finds the longest win streak within the season, not across season boundaries", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const active = await createSeason("Season 1", null);
    const past = await createSeason("Season 0", new Date());
    const base = Date.now();

    // Season 0 ends with a win right before the rollover...
    await createConfirmedMatchInSeason(player.id, opponent.id, past.id, player.id, new Date(base));
    // ...which must not extend a streak that starts in Season 1.
    const results = [true, true, true, false, true, true];
    for (let i = 0; i < results.length; i++) {
      await createConfirmedMatchInSeason(
        player.id,
        opponent.id,
        active.id,
        results[i] ? player.id : opponent.id,
        new Date(base + (i + 1) * 1000),
      );
    }

    const stats = await getSeasonStats(player.id);
    expect(stats?.bestWinStreak).toBe(3);
  });

  it("excludes practice matches from the record and streak", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const active = await createSeason("Season 1", null);
    const base = Date.now();

    await createConfirmedMatchInSeason(player.id, opponent.id, active.id, player.id, new Date(base));
    await createConfirmedMatchInSeason(player.id, opponent.id, active.id, player.id, new Date(base + 1000), {
      player1IsPracticing: true,
    });
    await createConfirmedMatchInSeason(opponent.id, player.id, active.id, opponent.id, new Date(base + 2000));

    const stats = await getSeasonStats(player.id);
    expect(stats?.totalWins).toBe(1);
    expect(stats?.totalLosses).toBe(1);
    expect(stats?.setsPlayed).toBe(2);
    expect(stats?.bestWinStreak).toBe(1);
  });

  it("returns null when no season is active", async () => {
    const player = await createTestUser();
    expect(await getSeasonStats(player.id)).toBeNull();
  });
});

describe("getHiddenRatingMatchIds", () => {
  async function createSeason(name: string, endsAt: Date | null) {
    return prisma.season.create({ data: { name, endsAt } });
  }

  async function confirmedMatchInSeason(
    p1: string,
    p2: string,
    seasonId: string,
    confirmedAt: Date,
    options: { player1IsPracticing?: boolean; mode?: MatchMode } = {},
  ) {
    return prisma.ratingMatch.create({
      data: {
        player1Id: p1,
        player2Id: p2,
        seasonId,
        status: MatchStatus.CONFIRMED,
        expiresAt: new Date(),
        reportedWinnerId: p1,
        confirmedAt,
        player1IsPracticing: options.player1IsPracticing ?? false,
        mode: options.mode ?? MatchMode.STANDARD,
      },
    });
  }

  it("hides the active season's opening sets, counting each track separately", async () => {
    const active = await createSeason("Season 1", null);
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();

    // One past the threshold on each track, so the first set that is public
    // again is in the fixture too.
    const perTrack = PROVISIONAL_GAMES_THRESHOLD + 1;
    const ranked: string[] = [];
    for (let i = 0; i < perTrack; i++) {
      const m = await confirmedMatchInSeason(player.id, opponent.id, active.id, new Date(base + i * 1000));
      ranked.push(m.id);
    }
    const practice: string[] = [];
    for (let i = 0; i < perTrack; i++) {
      const m = await confirmedMatchInSeason(player.id, opponent.id, active.id, new Date(base + 100_000 + i * 1000), {
        player1IsPracticing: true,
      });
      practice.push(m.id);
    }
    const randitto: string[] = [];
    for (let i = 0; i < perTrack; i++) {
      const m = await confirmedMatchInSeason(player.id, opponent.id, active.id, new Date(base + 20_000 + i * 1000), {
        mode: MatchMode.RANDITTO,
      });
      randitto.push(m.id);
    }

    const { changeIds, valueIds } = await getHiddenRatingMatchIds(player.id);

    // Every set up to the threshold hides its change on each track; the one
    // after it does not.
    expect(changeIds).toEqual(
      expect.arrayContaining([
        ...ranked.slice(0, PROVISIONAL_GAMES_THRESHOLD),
        ...practice.slice(0, PROVISIONAL_GAMES_THRESHOLD),
        ...randitto.slice(0, PROVISIONAL_GAMES_THRESHOLD),
      ]),
    );
    expect(changeIds).not.toContain(ranked[PROVISIONAL_GAMES_THRESHOLD]);
    expect(changeIds).not.toContain(practice[PROVISIONAL_GAMES_THRESHOLD]);
    expect(changeIds).not.toContain(randitto[PROVISIONAL_GAMES_THRESHOLD]);

    // The value window is one shorter (the graduation rating is public), and
    // non-main tracks never have one — RatingHistory holds no practice or
    // randitto rows.
    expect(valueIds).toEqual(expect.arrayContaining(ranked.slice(0, PROVISIONAL_GAMES_THRESHOLD - 1)));
    expect(valueIds).not.toContain(ranked[PROVISIONAL_GAMES_THRESHOLD - 1]);
    expect(valueIds).not.toContain(practice[0]);
    expect(valueIds).not.toContain(randitto[0]);
  });

  it("counts randitto sets against the randitto window, not the ranked one", async () => {
    const active = await createSeason("Season 1", null);
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();

    const randitto: string[] = [];
    for (let i = 0; i < 5; i++) {
      const m = await confirmedMatchInSeason(player.id, opponent.id, active.id, new Date(base + i * 1000), {
        mode: MatchMode.RANDITTO,
      });
      randitto.push(m.id);
    }
    // The first ranked set must still be treated as ranked #1, not as this
    // player's sixth set overall.
    const firstRanked = await confirmedMatchInSeason(player.id, opponent.id, active.id, new Date(base + 10_000));

    const { changeIds, valueIds } = await getHiddenRatingMatchIds(player.id);

    expect(changeIds).toEqual(expect.arrayContaining([...randitto, firstRanked.id]));
    expect(valueIds).toContain(firstRanked.id);
    expect(valueIds).not.toContain(randitto[0]);
  });

  it("never hides a match from an earlier season", async () => {
    await createSeason("Season 1", null);
    const past = await createSeason("Season 0", new Date());
    const player = await createTestUser();
    const opponent = await createTestUser();
    const m = await confirmedMatchInSeason(player.id, opponent.id, past.id, new Date());

    const { changeIds, valueIds } = await getHiddenRatingMatchIds(player.id);
    expect(changeIds).not.toContain(m.id);
    expect(valueIds).not.toContain(m.id);
  });

  it("hides nothing when no season is active", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    // No season row at all — the match can't carry a seasonId.
    await createConfirmedMatch(player.id, opponent.id);

    const { changeIds, valueIds } = await getHiddenRatingMatchIds(player.id);
    expect(changeIds).toEqual([]);
    expect(valueIds).toEqual([]);
  });
});

describe("getRatingChartPoints", () => {
  async function createSeason(name: string, endsAt: Date | null) {
    return prisma.season.create({ data: { name, endsAt } });
  }

  async function createConfirmedMatchInSeason(p1: string, p2: string, seasonId: string, confirmedAt: Date) {
    return prisma.ratingMatch.create({
      data: {
        player1Id: p1,
        player2Id: p2,
        seasonId,
        status: MatchStatus.CONFIRMED,
        expiresAt: new Date(),
        confirmedAt,
      },
    });
  }

  it("returns only the active season's points, dropping earlier seasons", async () => {
    const active = await createSeason("Season 1", null);
    const past = await createSeason("Season 0", new Date());
    const player = await createTestUser();
    const opponent = await createTestUser();

    const pastMatch = await createConfirmedMatchInSeason(player.id, opponent.id, past.id, new Date());
    await prisma.ratingHistory.create({
      data: { userId: player.id, matchId: pastMatch.id, ratingBefore: 1400, ratingAfter: 1420, delta: 20 },
    });
    const activeMatch = await createConfirmedMatchInSeason(player.id, opponent.id, active.id, new Date());
    await prisma.ratingHistory.create({
      data: { userId: player.id, matchId: activeMatch.id, ratingBefore: 1500, ratingAfter: 1510, delta: 10 },
    });

    const points = await getRatingChartPoints(player.id);
    expect(points.map((p) => p.rating)).toEqual([1510]);
  });

  it("omits the caller's hidden provisional matches", async () => {
    const active = await createSeason("Season 1", null);
    const player = await createTestUser();
    const opponent = await createTestUser();
    const m = await createConfirmedMatchInSeason(player.id, opponent.id, active.id, new Date());
    await prisma.ratingHistory.create({
      data: { userId: player.id, matchId: m.id, ratingBefore: 1500, ratingAfter: 1520, delta: 20 },
    });

    expect((await getRatingChartPoints(player.id)).map((p) => p.rating)).toEqual([1520]);
    expect((await getRatingChartPoints(player.id, 50, [m.id])).map((p) => p.rating)).toEqual([]);
  });

  it("returns nothing when no season is active", async () => {
    const player = await createTestUser();
    expect(await getRatingChartPoints(player.id)).toEqual([]);
  });
});

describe("getCurrentStreak", () => {
  async function createConfirmedMatchAt(p1: string, p2: string, reportedWinnerId: string, confirmedAt: Date) {
    return prisma.ratingMatch.create({
      data: {
        player1Id: p1,
        player2Id: p2,
        status: MatchStatus.CONFIRMED,
        expiresAt: new Date(),
        reportedWinnerId,
        confirmedAt,
      },
    });
  }

  // Regression: the profile page used to feed currentStreak with the same
  // 20-match history it paginates with, so any streak longer than 20 read
  // as exactly 20. The DB-backed version must not have that ceiling.
  it("reports streaks longer than 20 in full", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();
    // One loss, then 25 wins after it, so the current streak is 25.
    await createConfirmedMatchAt(player.id, opponent.id, opponent.id, new Date(base));
    for (let i = 1; i <= 25; i++) {
      await createConfirmedMatchAt(player.id, opponent.id, player.id, new Date(base + i * 1000));
    }

    expect(await getCurrentStreak(player.id)).toBe(25);
  });

  it("counts a leading run of losses as negative", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();
    await createConfirmedMatchAt(player.id, opponent.id, player.id, new Date(base));
    await createConfirmedMatchAt(player.id, opponent.id, opponent.id, new Date(base + 1000));
    await createConfirmedMatchAt(player.id, opponent.id, opponent.id, new Date(base + 2000));
    await createConfirmedMatchAt(player.id, opponent.id, opponent.id, new Date(base + 3000));

    expect(await getCurrentStreak(player.id)).toBe(-3);
  });

  it("skips practice matches instead of counting them or breaking the streak", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();
    await createConfirmedMatchAt(player.id, opponent.id, opponent.id, new Date(base));
    await createConfirmedMatchAt(player.id, opponent.id, player.id, new Date(base + 1000));
    await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player1IsPracticing: true,
    });
    await createConfirmedMatchAt(player.id, opponent.id, player.id, new Date(base + 2000));

    expect(await getCurrentStreak(player.id)).toBe(2);
  });

  it("is 0 for a player with no matches or only practice matches", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    expect(await getCurrentStreak(player.id)).toBe(0);

    await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player1IsPracticing: true,
    });
    expect(await getCurrentStreak(player.id)).toBe(0);
  });
});

describe("getPlayerMatchHistory", () => {
  it("includes the per-game score and the distinct characters played", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 2, player.id, "Terry", opponent.id, "Ken", opponent.id);
    await createGame(match.id, 3, player.id, "Cloud", opponent.id, "Ken", player.id);

    const [entry] = await getPlayerMatchHistory(player.id);
    expect(entry.score).toEqual({ wins: 2, losses: 1 });
    expect(entry.characters).toEqual([
      { character: "Terry", moveset: null },
      { character: "Cloud", moveset: null },
    ]);
    expect(entry.opponentCharacters).toEqual([{ character: "Ken", moveset: null }]);
  });

  it("carries a Mii's moveset into the summary and per-game details", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Mii Brawler", opponent.id, "Mii Gunner", player.id, null, {
      actorA: "1332",
      actorB: "2131",
    });
    await createGame(match.id, 2, player.id, "Mii Brawler", opponent.id, "Mii Gunner", opponent.id, null, {
      actorA: "1221",
      actorB: "2131",
    });

    const [entry] = await getPlayerMatchHistory(player.id);
    // A different code is a different pick, so both Brawler movesets survive.
    expect(entry.characters).toEqual([
      { character: "Mii Brawler", moveset: "1332" },
      { character: "Mii Brawler", moveset: "1221" },
    ]);
    expect(entry.opponentCharacters).toEqual([{ character: "Mii Gunner", moveset: "2131" }]);
    expect(entry.games).toEqual([
      {
        gameNumber: 1,
        character: "Mii Brawler",
        moveset: "1332",
        opponentCharacter: "Mii Gunner",
        opponentMoveset: "2131",
        stage: null,
        won: true,
      },
      {
        gameNumber: 2,
        character: "Mii Brawler",
        moveset: "1221",
        opponentCharacter: "Mii Gunner",
        opponentMoveset: "2131",
        stage: null,
        won: false,
      },
    ]);
  });

  it("ignores games with no decided winner when computing score", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id);
    await createGame(match.id, 2, player.id, null, opponent.id, null, null);

    const [entry] = await getPlayerMatchHistory(player.id);
    expect(entry.score).toEqual({ wins: 1, losses: 0 });
    expect(entry.characters).toEqual([{ character: "Terry", moveset: null }]);
  });

  it("returns an empty score and character list when no games were recorded", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(player.id, opponent.id);

    const [entry] = await getPlayerMatchHistory(player.id);
    expect(entry.score).toEqual({ wins: 0, losses: 0 });
    expect(entry.characters).toEqual([]);
    expect(entry.opponentCharacters).toEqual([]);
    expect(entry.games).toEqual([]);
  });

  it("includes per-game characters, stage, and winner for each game", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id, "Pokémon Stadium 2");
    await createGame(match.id, 2, player.id, "Terry", opponent.id, "Ken", opponent.id, "Final Destination");
    await createGame(match.id, 3, player.id, "Cloud", opponent.id, "Ken", player.id);

    const [entry] = await getPlayerMatchHistory(player.id);
    expect(entry.games).toEqual([
      {
        gameNumber: 1,
        character: "Terry",
        moveset: null,
        opponentCharacter: "Ken",
        opponentMoveset: null,
        stage: "Pokémon Stadium 2",
        won: true,
      },
      {
        gameNumber: 2,
        character: "Terry",
        moveset: null,
        opponentCharacter: "Ken",
        opponentMoveset: null,
        stage: "Final Destination",
        won: false,
      },
      {
        gameNumber: 3,
        character: "Cloud",
        moveset: null,
        opponentCharacter: "Ken",
        opponentMoveset: null,
        stage: null,
        won: true,
      },
    ]);
  });

  it("lists undecided games in the per-game details but excludes them from the score", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id);
    await createGame(match.id, 1, player.id, "Terry", opponent.id, "Ken", player.id, "Small Battlefield");
    await createGame(match.id, 2, player.id, "Mario", opponent.id, "Kirby", null, "Final Destination");

    const [entry] = await getPlayerMatchHistory(player.id);
    expect(entry.score).toEqual({ wins: 1, losses: 0 });
    expect(entry.games).toEqual([
      {
        gameNumber: 1,
        character: "Terry",
        moveset: null,
        opponentCharacter: "Ken",
        opponentMoveset: null,
        stage: "Small Battlefield",
        won: true,
      },
      {
        gameNumber: 2,
        character: "Mario",
        moveset: null,
        opponentCharacter: "Kirby",
        opponentMoveset: null,
        stage: "Final Destination",
        won: null,
      },
    ]);
  });

  // Real bug: a practice win showed up in the "Recent matches" record (and
  // its win-rate/streak badges, which are both derived from this list) even
  // though it's excluded from getCareerStats' lifetime record — same match
  // looked like a win in one place and didn't exist in the other, with no
  // indication why. Practice matches must stay invisible to the main
  // profile everywhere, not just in career totals.
  it("includes a match where the player's own side was practicing, flagged as such", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const practiceMatch = await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player1IsPracticing: true,
    });
    const realMatch = await createConfirmedMatch(player.id, opponent.id, { reportedWinnerId: opponent.id });

    const history = await getPlayerMatchHistory(player.id);
    expect(history).toHaveLength(2);
    const practiceEntry = history.find((m) => m.id === practiceMatch.id);
    const realEntry = history.find((m) => m.id === realMatch.id);
    expect(practiceEntry?.isPracticing).toBe(true);
    expect(realEntry?.isPracticing).toBe(false);
  });

  it("flags isPracticing based on the querying player's own side, not the opponent's", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player2IsPracticing: true,
    });

    const [entry] = await getPlayerMatchHistory(player.id);
    expect(entry.id).toBe(match.id);
    expect(entry.isPracticing).toBe(false);
  });

  it("paginates with limit/skip, newest first", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();
    const matches = [];
    for (let i = 0; i < 5; i++) {
      matches.push(
        await prisma.ratingMatch.create({
          data: {
            player1Id: player.id,
            player2Id: opponent.id,
            status: MatchStatus.CONFIRMED,
            expiresAt: new Date(),
            reportedWinnerId: player.id,
            confirmedAt: new Date(base + i * 1000),
          },
        }),
      );
    }
    // Newest (index 4) first.
    const expectedOrder = [...matches].reverse().map((m) => m.id);

    const page1 = await getPlayerMatchHistory(player.id, { limit: 2, skip: 0 });
    const page2 = await getPlayerMatchHistory(player.id, { limit: 2, skip: 2 });
    const page3 = await getPlayerMatchHistory(player.id, { limit: 2, skip: 4 });

    expect(page1.map((m) => m.id)).toEqual(expectedOrder.slice(0, 2));
    expect(page2.map((m) => m.id)).toEqual(expectedOrder.slice(2, 4));
    expect(page3.map((m) => m.id)).toEqual(expectedOrder.slice(4, 5));
  });
});

describe("getPlayerMatchCount", () => {
  it("counts every confirmed match, including practice ones", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(player.id, opponent.id, { reportedWinnerId: player.id });
    await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player1IsPracticing: true,
    });

    expect(await getPlayerMatchCount(player.id)).toBe(2);
  });

  it("returns 0 for a player with no confirmed matches", async () => {
    const player = await createTestUser();
    expect(await getPlayerMatchCount(player.id)).toBe(0);
  });
});

describe("match history filters", () => {
  async function createSeason(name: string, endsAt: Date | null) {
    return prisma.season.create({ data: { name, endsAt } });
  }

  async function createMatchInSeason(p1: string, p2: string, seasonId: string | null, confirmedAt: Date) {
    return prisma.ratingMatch.create({
      data: {
        player1Id: p1,
        player2Id: p2,
        seasonId,
        status: MatchStatus.CONFIRMED,
        expiresAt: new Date(),
        confirmedAt,
      },
    });
  }

  it("filters by season on both the rows and the count", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const active = await createSeason("Season 1", null);
    const past = await createSeason("Season 0", new Date());
    const base = Date.now();

    const inActive = await createMatchInSeason(player.id, opponent.id, active.id, new Date(base));
    await createMatchInSeason(player.id, opponent.id, past.id, new Date(base + 1000));

    const history = await getPlayerMatchHistory(player.id, { seasonId: active.id });
    expect(history.map((m) => m.id)).toEqual([inActive.id]);
    expect(await getPlayerMatchCount(player.id, { seasonId: active.id })).toBe(1);
  });

  it("filters by the character the player played", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();

    const foxSet = await createMatchInSeason(player.id, opponent.id, null, new Date(base));
    await createGame(foxSet.id, 1, player.id, "Fox", opponent.id, "Marth", player.id);
    const cloudSet = await createMatchInSeason(player.id, opponent.id, null, new Date(base + 1000));
    await createGame(cloudSet.id, 1, player.id, "Cloud", opponent.id, "Marth", player.id);

    const history = await getPlayerMatchHistory(player.id, { playedCharacter: "Fox" });
    expect(history.map((m) => m.id)).toEqual([foxSet.id]);
    expect(await getPlayerMatchCount(player.id, { playedCharacter: "Fox" })).toBe(1);
  });

  it("filters by the character the opponent played", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();

    const marthSet = await createMatchInSeason(player.id, opponent.id, null, new Date(base));
    await createGame(marthSet.id, 1, player.id, "Fox", opponent.id, "Marth", player.id);
    const falcoSet = await createMatchInSeason(player.id, opponent.id, null, new Date(base + 1000));
    await createGame(falcoSet.id, 1, player.id, "Fox", opponent.id, "Falco", player.id);

    const history = await getPlayerMatchHistory(player.id, { againstCharacter: "Marth" });
    expect(history.map((m) => m.id)).toEqual([marthSet.id]);
  });

  it("matches regardless of which side the player was on", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createMatchInSeason(opponent.id, player.id, null, new Date());
    // actorA is the opponent here, so the player's pick is actorB's.
    await createGame(match.id, 1, opponent.id, "Marth", player.id, "Fox", player.id);

    expect((await getPlayerMatchHistory(player.id, { playedCharacter: "Fox" })).map((m) => m.id)).toEqual([match.id]);
    expect((await getPlayerMatchHistory(player.id, { againstCharacter: "Marth" })).map((m) => m.id)).toEqual([
      match.id,
    ]);
  });

  it("counts a set for a character played in any of its games, not just the opener", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const match = await createMatchInSeason(player.id, opponent.id, null, new Date());
    await createGame(match.id, 1, player.id, "Fox", opponent.id, "Marth", player.id);
    await createGame(match.id, 2, player.id, "Falco", opponent.id, "Marth", player.id);

    expect((await getPlayerMatchHistory(player.id, { playedCharacter: "Falco" })).map((m) => m.id)).toEqual([match.id]);
  });

  it("requires both character filters on the same set", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    const base = Date.now();

    const both = await createMatchInSeason(player.id, opponent.id, null, new Date(base));
    await createGame(both.id, 1, player.id, "Fox", opponent.id, "Falco", player.id);
    const onlyPlayed = await createMatchInSeason(player.id, opponent.id, null, new Date(base + 1000));
    await createGame(onlyPlayed.id, 1, player.id, "Fox", opponent.id, "Marth", player.id);

    const history = await getPlayerMatchHistory(player.id, { playedCharacter: "Fox", againstCharacter: "Falco" });
    expect(history.map((m) => m.id)).toEqual([both.id]);
  });
});

describe("getTopRivals", () => {
  it("excludes matches where the player's own side was practicing", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(player.id, opponent.id, {
      reportedWinnerId: player.id,
      player1IsPracticing: true,
    });

    const rivals = await getTopRivals(player.id);
    expect(rivals).toEqual([]);
  });

  it("tallies wins and losses against the same opponent", async () => {
    const player = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(player.id, opponent.id, { reportedWinnerId: player.id });
    await createConfirmedMatch(player.id, opponent.id, { reportedWinnerId: opponent.id });

    const [rival] = await getTopRivals(player.id);
    expect(rival).toMatchObject({ opponentId: opponent.id, wins: 1, losses: 1 });
  });
});

describe("getHeadToHead", () => {
  it("returns null when the two players have never played each other", async () => {
    const viewer = await createTestUser();
    const opponent = await createTestUser();

    const result = await getHeadToHead(viewer.id, opponent.id);
    expect(result).toBeNull();
  });

  it("tallies wins and losses from the viewer's perspective", async () => {
    const viewer = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(viewer.id, opponent.id, { reportedWinnerId: viewer.id });
    await createConfirmedMatch(viewer.id, opponent.id, { reportedWinnerId: viewer.id });
    await createConfirmedMatch(viewer.id, opponent.id, { reportedWinnerId: opponent.id });

    const result = await getHeadToHead(viewer.id, opponent.id);
    expect(result).toEqual({ wins: 2, losses: 1 });
  });

  it("excludes matches where either side was practicing", async () => {
    const viewer = await createTestUser();
    const opponent = await createTestUser();
    await createConfirmedMatch(viewer.id, opponent.id, {
      reportedWinnerId: viewer.id,
      player1IsPracticing: true,
    });

    const result = await getHeadToHead(viewer.id, opponent.id);
    expect(result).toBeNull();
  });

  it("excludes matches that haven't confirmed yet", async () => {
    const viewer = await createTestUser();
    const opponent = await createTestUser();
    await createPendingMatch(viewer.id, opponent.id);

    const result = await getHeadToHead(viewer.id, opponent.id);
    expect(result).toBeNull();
  });

  it("only counts matches against that specific opponent, not other opponents", async () => {
    const viewer = await createTestUser();
    const opponent = await createTestUser();
    const someoneElse = await createTestUser();
    await createConfirmedMatch(viewer.id, opponent.id, { reportedWinnerId: viewer.id });
    await createConfirmedMatch(viewer.id, someoneElse.id, { reportedWinnerId: someoneElse.id });

    const result = await getHeadToHead(viewer.id, opponent.id);
    expect(result).toEqual({ wins: 1, losses: 0 });
  });
});

describe("getPlayerProfile", () => {
  it("keeps a live account's Discord name", async () => {
    const player = await createTestUser({ discordUsername: "someDiscordName" });

    const profile = await getPlayerProfile(player.id);
    expect(profile?.discordUsername).toBe("someDiscordName");
  });

  it("blanks the Discord name for an account deleted before hideDiscordUsername existed", async () => {
    // The pre-migration shape: anonymized username/discordId, but the privacy
    // flag left at its default false, so the row would otherwise still expose
    // the name on the profile.
    const deleted = await createTestUser({
      username: DELETED_USERNAME,
      discordId: "deleted-someoldid",
      discordUsername: "someDiscordName",
      hideDiscordUsername: false,
    });

    const profile = await getPlayerProfile(deleted.id);
    expect(profile?.discordUsername).toBeNull();
  });

  it("blanks the Discord name for a Discord-side deletion still named 'Deleted User'", async () => {
    const deleted = await createTestUser({ username: DELETED_USERNAME, discordUsername: "Deleted User" });

    const profile = await getPlayerProfile(deleted.id);
    expect(profile?.discordUsername).toBeNull();
  });

  it("still surfaces a deleted account's Discord name to a mod/admin viewer", async () => {
    const deleted = await createTestUser({
      username: DELETED_USERNAME,
      discordId: "deleted-someoldid",
      discordUsername: "someDiscordName",
      hideDiscordUsername: false,
    });

    const profile = await getPlayerProfile(deleted.id, true);
    expect(profile?.discordUsername).toBe("someDiscordName");
  });
});
