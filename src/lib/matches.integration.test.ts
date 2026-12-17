import { describe, it, expect } from "vitest";
import { prisma } from "@/lib/db";
import {
  adminCorrectOldMatchResult,
  adminForceConfirmMatch,
  adminOverrideMatchResult,
  applyEloAndConfirm,
  CANCEL_GRACE_PERIOD_SECONDS,
  cancelMatch,
  expectedScore,
  getLatestMatchForUser,
  getUnresolvedMatchForUser,
  hasOpponentEngaged,
  kFactor,
  leaveMatch,
  requestMutualCancel,
  requestRematch,
  requestResultCorrection,
  resolveMatchCorrection,
  surrenderMatch,
} from "@/lib/matches";
import { REMATCH_COMPOUNDING_FACTOR } from "@/lib/rematch-chain";

// Past the free-cancel grace period, so tests exercising a successful
// cancelMatch don't have to actually wait it out in real time.
const PAST_GRACE_PERIOD = new Date(Date.now() - (CANCEL_GRACE_PERIOD_SECONDS + 5) * 1000);
import { reportGameResult } from "@/lib/match-games";
import { blockUser } from "@/lib/blocks";
import { fileConnectionReport } from "@/lib/reports";
import { endActiveSeasonAndStartNext } from "@/lib/seasons";
import { CANCEL_SUSPEND_MIN_CANCELS } from "@/lib/account";
import {
  ConfirmationMethod,
  LobbyEntryStatus,
  MatchMode,
  MatchStatus,
  PairingMethod,
  RatingAlgorithm,
  UserStatus,
} from "@/generated/prisma/enums";
import { createTestUser } from "@/test/factories";

async function createConfirmedMatch(winnerId: string, loserId: string) {
  const match = await prisma.ratingMatch.create({
    data: {
      player1Id: winnerId,
      player2Id: loserId,
      status: MatchStatus.PENDING_REPORT,
      expiresAt: new Date(),
      // applyEloAndConfirm doesn't set these itself — production sets them
      // via the report flow before ever calling it.
      reportedWinnerId: winnerId,
      reportedById: winnerId,
      reportedAt: new Date(),
    },
  });
  await prisma.$transaction((tx) =>
    applyEloAndConfirm(tx, match, winnerId, ConfirmationMethod.SELF_CONFIRMED, {
      winnerId,
      reporterId: winnerId,
    }),
  );
  return prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
}

describe("getUnresolvedMatchForUser / getLatestMatchForUser connectionReports", () => {
  it("includes the current user's own connection report but not the opponent's", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: a.id, player2Id: b.id, status: "PENDING_REPORT", expiresAt: new Date() },
    });

    await fileConnectionReport(a.id, match.id);

    const forReporter = await getUnresolvedMatchForUser(a.id);
    expect(forReporter?.connectionReports).toHaveLength(1);

    const forOpponent = await getUnresolvedMatchForUser(b.id);
    expect(forOpponent?.connectionReports).toHaveLength(0);
  });

  it("returns an empty connectionReports array when nobody has reported", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    await prisma.ratingMatch.create({
      data: { player1Id: a.id, player2Id: b.id, status: "CONFIRMED", expiresAt: new Date() },
    });

    const result = await getLatestMatchForUser(a.id);
    expect(result?.connectionReports).toHaveLength(0);
  });
});

describe("applyEloAndConfirm", () => {
  it("confirms the match, updates both ratings, and records history", async () => {
    const winner = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const loser = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: winner.id,
        player2Id: loser.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, winner.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: winner.id,
        reporterId: winner.id,
      }),
    );

    const updatedMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updatedMatch.status).toBe(MatchStatus.CONFIRMED);
    expect(updatedMatch.player1RatingAfter).toBeGreaterThan(updatedMatch.player1RatingBefore!);
    expect(updatedMatch.player2RatingAfter).toBeLessThan(updatedMatch.player2RatingBefore!);

    const [updatedWinner, updatedLoser] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: winner.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: loser.id } }),
    ]);
    expect(updatedWinner.rating).toBe(updatedMatch.player1RatingAfter);
    expect(updatedWinner.gamesPlayed).toBe(21);
    expect(updatedLoser.rating).toBe(updatedMatch.player2RatingAfter);
    expect(updatedLoser.gamesPlayed).toBe(21);

    const history = await prisma.ratingHistory.findMany({ where: { matchId: match.id } });
    expect(history).toHaveLength(2);
  });

  it("caps the rating swing at 30 even for a massive rating-gap upset", async () => {
    const underdog = await createTestUser({ rating: 1000, gamesPlayed: 0 });
    const favorite = await createTestUser({ rating: 2500, gamesPlayed: 0 });
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: underdog.id,
        player2Id: favorite.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, underdog.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: underdog.id,
        reporterId: underdog.id,
      }),
    );

    const [updatedUnderdog, updatedFavorite] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: underdog.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: favorite.id } }),
    ]);
    expect(updatedUnderdog.rating).toBe(1030);
    expect(updatedFavorite.rating).toBe(2470);
  });

  it("gives a lower-rated provisional winner a bigger swing than an established player", async () => {
    const provisionalWinner = await createTestUser({ rating: 1500, gamesPlayed: 3 });
    const establishedLoser = await createTestUser({ rating: 1500, gamesPlayed: 40 });
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: provisionalWinner.id,
        player2Id: establishedLoser.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, provisionalWinner.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: provisionalWinner.id,
        reporterId: provisionalWinner.id,
      }),
    );

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    const winnerGain = updated.player1RatingAfter! - updated.player1RatingBefore!;
    const loserLoss = updated.player2RatingBefore! - updated.player2RatingAfter!;
    expect(winnerGain).toBeGreaterThan(loserLoss);
  });

  it("updates practiceRating instead of rating for a practicing side, and never touches the opponent's main rating twice", async () => {
    const practicing = await createTestUser({
      rating: 1500,
      gamesPlayed: 20,
      practiceRating: 1400,
      practiceGamesPlayed: 3,
    });
    const normal = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: practicing.id,
        player2Id: normal.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
        player1IsPracticing: true,
      },
    });

    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, practicing.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: practicing.id,
        reporterId: practicing.id,
      }),
    );

    const updatedMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updatedMatch.player1RatingBefore).toBe(1400); // practiceRating, not rating

    const [updatedPracticing, updatedNormal] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: practicing.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: normal.id } }),
    ]);
    expect(updatedPracticing.rating).toBe(1500); // untouched
    expect(updatedPracticing.gamesPlayed).toBe(20); // untouched
    expect(updatedPracticing.practiceRating).toBe(updatedMatch.player1RatingAfter);
    expect(updatedPracticing.practiceGamesPlayed).toBe(4);
    expect(updatedNormal.rating).toBe(updatedMatch.player2RatingAfter);
    expect(updatedNormal.gamesPlayed).toBe(21);

    // Only the non-practicing side gets a RatingHistory row — that table
    // backs the main rating-over-time chart, which a practice result has no
    // business appearing in.
    const history = await prisma.ratingHistory.findMany({ where: { matchId: match.id } });
    expect(history).toHaveLength(1);
    expect(history[0].userId).toBe(normal.id);
  });

  it("auto-posts a Gold supporter's post-match message to the match chat", async () => {
    const gold = await createTestUser({
      isSupporter: true,
      isGoldSupporter: true,
      supporterExpiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24),
      postMatchMessage: "GG, good games!",
    });
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(gold.id, opponent.id);

    const comments = await prisma.matchComment.findMany({ where: { matchId: match.id } });
    expect(comments).toHaveLength(1);
    expect(comments[0].authorId).toBe(gold.id);
    expect(comments[0].body).toBe("GG, good games!");
  });

  it("does not auto-post a message for a non-Gold account, even with one saved", async () => {
    const notGold = await createTestUser({ postMatchMessage: "GG, good games!" });
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(notGold.id, opponent.id);

    const comments = await prisma.matchComment.findMany({ where: { matchId: match.id } });
    expect(comments).toHaveLength(0);
  });

  it("does not auto-post for a Gold account whose grace period has lapsed", async () => {
    const lapsedGold = await createTestUser({
      isSupporter: true,
      isGoldSupporter: true,
      supporterExpiresAt: new Date(Date.now() - 1000 * 60 * 60 * 24),
      postMatchMessage: "GG, good games!",
    });
    const opponent = await createTestUser();
    const match = await createConfirmedMatch(lapsedGold.id, opponent.id);

    const comments = await prisma.matchComment.findMany({ where: { matchId: match.id } });
    expect(comments).toHaveLength(0);
  });
});

// The Elo cases above run against an implicit Season 1 (created by
// applyEloAndConfirm itself, defaulting to ELO). These exercise the other
// branch of nextRatingStates: an explicitly Glicko-2 season.
describe("applyEloAndConfirm — Glicko-2 season", () => {
  async function startGlickoSeason() {
    return prisma.season.create({ data: { name: "Glicko Season", algorithm: RatingAlgorithm.GLICKO2 } });
  }

  it("rates the match with Glicko-2 and snapshots the full pre/post state", async () => {
    await startGlickoSeason();
    const winner = await createTestUser({ rating: 1500, gamesPlayed: 0 });
    const loser = await createTestUser({ rating: 1500, gamesPlayed: 0 });
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: winner.id,
        player2Id: loser.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, winner.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: winner.id,
        reporterId: winner.id,
      }),
    );

    const updatedMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    // Both the rating AND the Glicko-2 rd/volatility are recorded on both sides.
    expect(updatedMatch.player1RdBefore).toBeCloseTo(350);
    expect(updatedMatch.player1VolatilityBefore).toBeCloseTo(0.06);
    expect(updatedMatch.player1RdAfter!).toBeLessThan(updatedMatch.player1RdBefore!);
    expect(updatedMatch.player2RdAfter!).toBeLessThan(updatedMatch.player2RdBefore!);

    const [updatedWinner, updatedLoser] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: winner.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: loser.id } }),
    ]);
    // Unlike Elo's Math.round, Glicko-2 keeps fractional precision...
    expect(updatedWinner.rating % 1).not.toBe(0);
    expect(updatedWinner.rating).toBe(updatedMatch.player1RatingAfter);
    expect(updatedWinner.rating).toBeGreaterThan(1500);
    expect(updatedLoser.rating).toBeLessThan(1500);
    // ...and the user's live RD matches the snapshot.
    expect(updatedWinner.ratingDeviation).toBe(updatedMatch.player1RdAfter);
  });

  it("is not bounded by Elo's MAX_RATING_DELTA for a huge upset", async () => {
    await startGlickoSeason();
    const underdog = await createTestUser({ rating: 1000, gamesPlayed: 0 });
    const favorite = await createTestUser({ rating: 2500, gamesPlayed: 0 });
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: underdog.id,
        player2Id: favorite.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, underdog.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: underdog.id,
        reporterId: underdog.id,
      }),
    );

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.player1RatingAfter! - updated.player1RatingBefore!).toBeGreaterThan(30);
  });

  it("recomputes from the stored pre-match state when a result is corrected", async () => {
    await startGlickoSeason();
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 0 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 0 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 reported as winner

    const first = await requestResultCorrection(p1.id, match.id, p2.id); // p1 now says p2 won
    expect(first.applied).toBe(false);
    const applied = await requestResultCorrection(p2.id, match.id, p2.id); // p2 agrees
    expect(applied.applied).toBe(true);

    const corrected = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(corrected.reportedWinnerId).toBe(p2.id);

    const [u1, u2] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: p1.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: p2.id } }),
    ]);
    // The reversal flips who's above/below the 1500 baseline, and the live
    // ratings track the corrected snapshots exactly.
    expect(u1.rating).toBeLessThan(1500);
    expect(u2.rating).toBeGreaterThan(1500);
    expect(u1.rating).toBe(corrected.player1RatingAfter);
    expect(u2.rating).toBe(corrected.player2RatingAfter);
  });

  it("ages RD for time since each player's last confirmed match", async () => {
    // Season and the players' last matches both start well before "now", so
    // the gap is real inactivity rather than a freshly-created fixture.
    const seasonStartsAt = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    await prisma.season.create({
      data: { name: "Glicko Season", algorithm: RatingAlgorithm.GLICKO2, startsAt: seasonStartsAt },
    });
    const idle = await createTestUser({ rating: 1600, gamesPlayed: 20, ratingDeviation: 60 });
    const opponent = await createTestUser({ rating: 1600, gamesPlayed: 20, ratingDeviation: 60 });

    const lastPlayedAt = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    for (const user of [idle, opponent]) {
      await prisma.ratingMatch.create({
        data: {
          player1Id: user.id,
          player2Id: (await createTestUser()).id,
          status: MatchStatus.CONFIRMED,
          confirmedAt: lastPlayedAt,
          expiresAt: lastPlayedAt,
        },
      });
    }

    const match = await prisma.ratingMatch.create({
      data: { player1Id: idle.id, player2Id: opponent.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, idle.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: idle.id,
        reporterId: idle.id,
      }),
    );

    const rated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    // The pre-game snapshot is the AGED state: two months off pushes RD up from
    // the stored 60 before the game itself shrinks it again.
    expect(rated.player1RdBefore!).toBeGreaterThan(60);
    expect(rated.player1RdBefore!).toBeLessThanOrEqual(350);
    expect(rated.player2RdBefore!).toBeGreaterThan(60);
  });
});

describe("requestResultCorrection", () => {
  it("does nothing until both sides submit the same correction", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 reported as winner

    const first = await requestResultCorrection(p1.id, match.id, p2.id); // p1 now says p2 won
    expect(first.applied).toBe(false);

    const stillUnchanged = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(stillUnchanged.reportedWinnerId).toBe(p1.id);
    expect(stillUnchanged.player1RatingAfter).toBe(match.player1RatingAfter);
  });

  it("reverses and reapplies Elo from the original pre-match ratings when both sides agree", async () => {
    // Pin the season's algorithm: these assertions are Elo arithmetic, and
    // until the Japanese instance was removed they only held because the
    // local environment happened to configure that instance, whose seasons
    // ran Elo. The instance a test runs under should not decide its math.
    await prisma.season.create({ data: { name: "Elo Season", algorithm: RatingAlgorithm.ELO } });
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 (player1) wins originally

    await requestResultCorrection(p1.id, match.id, p2.id); // p1 admits p2 actually won
    const second = await requestResultCorrection(p2.id, match.id, p2.id); // p2 agrees p2 won
    expect(second.applied).toBe(true);

    const corrected = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(corrected.reportedWinnerId).toBe(p2.id);
    expect(corrected.confirmationMethod).toBe("CORRECTED");
    expect(corrected.correctionWinnerId).toBeNull();
    expect(corrected.correctionReportedById).toBeNull();

    // Symmetric ratings before the match (both 1500, both 20 games), so
    // reversing the win should land p2 exactly where p1 originally landed,
    // and vice versa.
    expect(corrected.player2RatingAfter).toBe(match.player1RatingAfter);
    expect(corrected.player1RatingAfter).toBe(match.player2RatingAfter);

    const [updatedP1, updatedP2] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: p1.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: p2.id } }),
    ]);
    expect(updatedP1.rating).toBe(corrected.player1RatingAfter);
    expect(updatedP2.rating).toBe(corrected.player2RatingAfter);
    // gamesPlayed must not double-count — this isn't a new game.
    expect(updatedP1.gamesPlayed).toBe(21);
    expect(updatedP2.gamesPlayed).toBe(21);

    const history = await prisma.ratingHistory.findMany({
      where: { matchId: match.id },
      orderBy: { createdAt: "asc" },
    });
    expect(history).toHaveLength(4); // 2 from the original confirm, 2 from the correction
  });

  it("flags correctionDisputed when the two sides disagree", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 confirmed as winner

    await requestResultCorrection(p1.id, match.id, p2.id); // p1 admits p2 actually won
    const second = await requestResultCorrection(p2.id, match.id, p1.id); // p2 insists p1 really won
    expect(second.applied).toBe(false);
    expect(second.disputed).toBe(true);

    const disputed = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(disputed.correctionDisputed).toBe(true);
    expect(disputed.reportedWinnerId).toBe(p1.id); // untouched until a mod resolves it
  });

  it("rejects a correction once a newer match has been confirmed for either player", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p3 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id);
    await createConfirmedMatch(p1.id, p3.id); // p1 plays again after

    await expect(requestResultCorrection(p1.id, match.id, p2.id)).rejects.toThrow(/newer match/i);
  });

  it("rejects a correction once the match's season has ended", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id);

    await endActiveSeasonAndStartNext();

    await expect(requestResultCorrection(p1.id, match.id, p2.id)).rejects.toThrow(/season has ended/i);
  });

  it("rejects a non-participant", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const outsider = await createTestUser();
    const match = await createConfirmedMatch(p1.id, p2.id);

    await expect(requestResultCorrection(outsider.id, match.id, p2.id)).rejects.toThrow(/not a participant/i);
  });
});

describe("resolveMatchCorrection", () => {
  it("applies a mod's decision on a disputed correction", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id);

    await requestResultCorrection(p1.id, match.id, p1.id); // p1 says p1 (self) won — no change
    await requestResultCorrection(p2.id, match.id, p2.id); // p2 disagrees, says p2 won

    const disputed = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(disputed.correctionDisputed).toBe(true);

    await resolveMatchCorrection(match.id, p2.id);

    const resolved = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(resolved.correctionDisputed).toBe(false);
    expect(resolved.reportedWinnerId).toBe(p2.id);
  });
});

describe("adminOverrideMatchResult", () => {
  it("changes the winner and reapplies Elo without needing a prior dispute", async () => {
    // Pin the season's algorithm: these assertions are Elo arithmetic, and
    // until the Japanese instance was removed they only held because the
    // local environment happened to configure that instance, whose seasons
    // ran Elo. The instance a test runs under should not decide its math.
    await prisma.season.create({ data: { name: "Elo Season", algorithm: RatingAlgorithm.ELO } });
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 confirmed as winner

    await adminOverrideMatchResult(match.id, p2.id);

    const overridden = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(overridden.reportedWinnerId).toBe(p2.id);
    expect(overridden.confirmationMethod).toBe("CORRECTED");
    expect(overridden.player2RatingAfter).toBe(match.player1RatingAfter);

    const [updatedP1, updatedP2] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: p1.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: p2.id } }),
    ]);
    expect(updatedP1.gamesPlayed).toBe(21);
    expect(updatedP2.gamesPlayed).toBe(21);
  });

  it("writes no ±0 history row when the correction keeps the standing result", async () => {
    // Every rated set moves both sides by at least 1. A correction that lands
    // on the winner already standing moves nobody, and a 0 row in history
    // would read as a set that didn't count.
    await prisma.season.create({ data: { name: "Elo Season", algorithm: RatingAlgorithm.ELO } });
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 confirmed as winner

    await adminOverrideMatchResult(match.id, p1.id);

    const rows = await prisma.ratingHistory.findMany({ where: { matchId: match.id } });
    expect(rows.every((row) => row.delta !== 0)).toBe(true);
  });

  it("rejects a non-confirmed match", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await expect(adminOverrideMatchResult(match.id, p2.id)).rejects.toThrow(/only a confirmed match/i);
  });

  it("rejects it once a newer match has been confirmed for either player, same as a self-service correction", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p3 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id);
    await createConfirmedMatch(p1.id, p3.id);

    await expect(adminOverrideMatchResult(match.id, p2.id)).rejects.toThrow(/newer match/i);
  });
});

describe("adminCorrectOldMatchResult", () => {
  it("flips the winner and adjusts current rating by the negated delta, even with newer matches on top", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p3 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 confirmed as winner
    // A newer match for p1 — this is exactly what blocks adminOverrideMatchResult,
    // but shouldn't block this relative-delta path.
    await createConfirmedMatch(p1.id, p3.id);

    const [p1BeforeCorrection, p2BeforeCorrection] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: p1.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: p2.id } }),
    ]);
    const matchBefore = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    const p1OriginalDelta = matchBefore.player1RatingAfter! - matchBefore.player1RatingBefore!;
    const p2OriginalDelta = matchBefore.player2RatingAfter! - matchBefore.player2RatingBefore!;
    const p3Before = await prisma.user.findUniqueOrThrow({ where: { id: p3.id } });

    await adminCorrectOldMatchResult(match.id, p2.id);

    const corrected = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(corrected.reportedWinnerId).toBe(p2.id);
    expect(corrected.confirmationMethod).toBe("CORRECTED");

    const [p1After, p2After] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: p1.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: p2.id } }),
    ]);
    expect(p1After.rating).toBe(Math.round(p1BeforeCorrection.rating - 2 * p1OriginalDelta));
    expect(p2After.rating).toBe(Math.round(p2BeforeCorrection.rating - 2 * p2OriginalDelta));
    // p3's rating (from the newer match) must be untouched — this path doesn't
    // ripple through anything downstream of the corrected match.
    const p3After = await prisma.user.findUniqueOrThrow({ where: { id: p3.id } });
    expect(p3After.rating).toBe(p3Before.rating);
  });

  it("flips each game's recorded winner to the other player", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id);
    await prisma.matchGame.createMany({
      data: [
        {
          matchId: match.id,
          gameNumber: 1,
          actorAId: p1.id,
          actorAStrikes: 1,
          actorBId: p2.id,
          actorBStrikes: 2,
          winnerId: p2.id,
        },
        {
          matchId: match.id,
          gameNumber: 2,
          actorAId: p2.id,
          actorAStrikes: 1,
          actorBId: p1.id,
          actorBStrikes: 2,
          winnerId: p1.id,
        },
        {
          matchId: match.id,
          gameNumber: 3,
          actorAId: p1.id,
          actorAStrikes: 1,
          actorBId: p2.id,
          actorBStrikes: 2,
          winnerId: p1.id,
        },
      ],
    });

    await adminCorrectOldMatchResult(match.id, p2.id);

    const games = await prisma.matchGame.findMany({
      where: { matchId: match.id },
      orderBy: { gameNumber: "asc" },
    });
    expect(games.map((g) => g.winnerId)).toEqual([p1.id, p2.id, p2.id]);
  });

  it("updates the match's own before/after snapshot to match the flipped winner", async () => {
    // Regression test: a match corrected via this path used to keep showing
    // its original (pre-correction) rating numbers on the match row itself —
    // getPlayerMatchHistory reads those columns directly, not RatingHistory,
    // so the new winner's profile showed them winning next to a rating line
    // that still said they lost.
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id); // p1 recorded as winner, gained rating

    await adminCorrectOldMatchResult(match.id, p2.id);

    const [corrected, p1After, p2After] = await Promise.all([
      prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: p1.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: p2.id } }),
    ]);
    // p2 (the corrected winner) should show a rating gain on the match row,
    // not the original loss — and vice versa for p1.
    expect(corrected.player2RatingAfter!).toBeGreaterThan(corrected.player2RatingBefore!);
    expect(corrected.player1RatingAfter!).toBeLessThan(corrected.player1RatingBefore!);
    // The snapshot should also match each player's actual resulting rating.
    expect(corrected.player1RatingAfter).toBe(p1After.rating);
    expect(corrected.player2RatingAfter).toBe(p2After.rating);
  });

  it("rejects a non-confirmed match", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await expect(adminCorrectOldMatchResult(match.id, p2.id)).rejects.toThrow(/only a confirmed match/i);
  });

  it("rejects when the requested winner is already the recorded winner", async () => {
    const p1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const p2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const match = await createConfirmedMatch(p1.id, p2.id);

    await expect(adminCorrectOldMatchResult(match.id, p1.id)).rejects.toThrow(/already has that winner/i);
  });
});

describe("cancelMatch", () => {
  it("allows cancelling before anything has happened", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: p1.id,
        player2Id: p2.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
        createdAt: PAST_GRACE_PERIOD,
      },
    });

    await cancelMatch(p1.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.CANCELLED);
  });

  it("blocks cancelling before the grace period has elapsed, even with no opponent activity", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await expect(cancelMatch(p1.id, match.id)).rejects.toThrow(/moment to show up/i);
  });

  it("blocks cancelling once a game has been decided (the dodge-a-loss exploit)", async () => {
    const winner = await createTestUser();
    const loser = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: winner.id, player2Id: loser.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: winner.id,
        actorAStrikes: 1,
        actorBId: loser.id,
        actorBStrikes: 2,
        winnerId: winner.id,
      },
    });

    await expect(cancelMatch(loser.id, match.id)).rejects.toThrow(/decided or reported/i);
  });

  it("blocks cancelling once a game has an unconfirmed report pending", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        reportedWinnerId: p1.id,
        reportedById: p2.id,
        reportedAt: new Date(),
      },
    });

    await expect(cancelMatch(p2.id, match.id)).rejects.toThrow(/decided or reported/i);
  });

  async function cancelPendingMatch(userId: string, opponentId: string) {
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: userId,
        player2Id: opponentId,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
        createdAt: PAST_GRACE_PERIOD,
      },
    });
    await cancelMatch(userId, match.id);
  }

  it("suspends the account on the exact cancel that crosses the suspend threshold", async () => {
    const canceller = await createTestUser({ cancelCount: CANCEL_SUSPEND_MIN_CANCELS - 1, gamesPlayed: 0 });
    const opponent = await createTestUser();

    await cancelPendingMatch(canceller.id, opponent.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: canceller.id } });
    expect(updated.cancelCount).toBe(CANCEL_SUSPEND_MIN_CANCELS);
    expect(updated.status).toBe(UserStatus.SUSPENDED);
    expect(updated.suspendedUntil).not.toBeNull();
    expect(updated.suspendedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("doesn't suspend a low cancel count relative to games played", async () => {
    const canceller = await createTestUser({ cancelCount: 0, gamesPlayed: 200 });
    const opponent = await createTestUser();

    await cancelPendingMatch(canceller.id, opponent.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: canceller.id } });
    expect(updated.status).toBe(UserStatus.ACTIVE);
  });

  it("doesn't re-suspend (or reset the timer) on a later cancel past the threshold", async () => {
    const canceller = await createTestUser({ cancelCount: CANCEL_SUSPEND_MIN_CANCELS, gamesPlayed: 0 });
    const opponent = await createTestUser();
    // Simulate the suspension already having happened, with the clock ticking down.
    const originalSuspendedUntil = new Date(Date.now() + 60 * 60 * 1000);
    await prisma.user.update({
      where: { id: canceller.id },
      data: { status: UserStatus.SUSPENDED, suspendedUntil: originalSuspendedUntil },
    });

    await cancelPendingMatch(canceller.id, opponent.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: canceller.id } });
    expect(updated.suspendedUntil!.getTime()).toBe(originalSuspendedUntil.getTime());
  });

  it("doesn't downgrade an already-banned account to suspended", async () => {
    const canceller = await createTestUser({
      cancelCount: CANCEL_SUSPEND_MIN_CANCELS - 1,
      gamesPlayed: 0,
      status: UserStatus.BANNED,
    });
    const opponent = await createTestUser();

    await cancelPendingMatch(canceller.id, opponent.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: canceller.id } });
    expect(updated.status).toBe(UserStatus.BANNED);
  });

  it("stays free when only the canceller (not the opponent) has acted", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: p1.id,
        player2Id: p2.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
        createdAt: PAST_GRACE_PERIOD,
      },
    });
    // p2 (the canceller) locked in a character; p1 (the opponent) never touched it.
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        actorBCharacter: "Mario",
        stagesRemaining: [],
      },
    });

    await cancelMatch(p2.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.CANCELLED);
  });

  it("blocks the free cancel once the opponent has locked in a character", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        actorBCharacter: "Fox",
        stagesRemaining: [],
      },
    });

    await expect(cancelMatch(p1.id, match.id)).rejects.toThrow(/no longer free/i);
  });

  it("blocks the free cancel once the opponent has struck a stage", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    // p1 is actorA (strikes first) — one struck stage means p1 (the opponent
    // of p2 here) has acted.
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        struckStages: ["Battlefield"],
        stagesRemaining: ["Final Destination"],
      },
    });

    await expect(cancelMatch(p2.id, match.id)).rejects.toThrow(/no longer free/i);
  });

  it("blocks the free cancel once the opponent has sent a chat message", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.matchComment.create({ data: { matchId: match.id, authorId: p2.id, body: "gl hf" } });

    await expect(cancelMatch(p1.id, match.id)).rejects.toThrow(/no longer free/i);
  });

  // Real incident: an opponent set the room code, then vanished without ever
  // locking a character, striking a stage, or saying anything — the other
  // player tried to back out expecting a free cancel and instead got told it
  // now counted as a surrender. Typing in a code takes seconds and proves
  // nothing about sticking around, unlike the other three signals, so it no
  // longer counts as engagement on its own (see hasOpponentEngaged).
  it("still allows a free cancel when the opponent has only set the room code", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: p1.id,
        player2Id: p2.id,
        status: MatchStatus.PENDING_REPORT,
        createdAt: PAST_GRACE_PERIOD,
        expiresAt: new Date(),
        roomCode: "ABC123",
        roomCodeSetById: p2.id,
      },
    });

    await expect(cancelMatch(p1.id, match.id)).resolves.toBeUndefined();
    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.CANCELLED);
  });

  // The complaint this came from: a player cancelled several sets where the
  // opponent never turned up, and the resulting cancelCount locked them out
  // of self-declaring a wired connection. Showing up and then backing out
  // because nobody else did is the one case the counter should not charge —
  // waiting instead would have won them the set outright.
  it("doesn't count the cancel when the canceller locked in and the opponent never did", async () => {
    const shownUp = await createTestUser({ cancelCount: 4, gamesPlayed: 11 });
    const ghost = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: shownUp.id,
        player2Id: ghost.id,
        status: MatchStatus.PENDING_REPORT,
        createdAt: PAST_GRACE_PERIOD,
        expiresAt: new Date(),
      },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: shownUp.id,
        actorAStrikes: 0,
        actorACharacter: "Isabelle",
        actorBId: ghost.id,
        actorBStrikes: 0,
      },
    });

    await cancelMatch(shownUp.id, match.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: shownUp.id } });
    expect(updated.cancelCount).toBe(4);
    expect(await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } })).toMatchObject({
      status: MatchStatus.CANCELLED,
    });
  });

  it("still counts the cancel when neither side did anything", async () => {
    const canceller = await createTestUser({ cancelCount: 4, gamesPlayed: 11 });
    const ghost = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: canceller.id,
        player2Id: ghost.id,
        status: MatchStatus.PENDING_REPORT,
        createdAt: PAST_GRACE_PERIOD,
        expiresAt: new Date(),
      },
    });

    await cancelMatch(canceller.id, match.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: canceller.id } });
    expect(updated.cancelCount).toBe(5);
  });

  // The uncounted branch returns early, so the suspend/warning path has to be
  // skipped with it — otherwise a player at the threshold would be suspended
  // on a cancel that never incremented anything.
  it("doesn't suspend on an uncounted cancel even at the suspend threshold", async () => {
    const shownUp = await createTestUser({ cancelCount: CANCEL_SUSPEND_MIN_CANCELS - 1, gamesPlayed: 0 });
    const ghost = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: shownUp.id,
        player2Id: ghost.id,
        status: MatchStatus.PENDING_REPORT,
        createdAt: PAST_GRACE_PERIOD,
        expiresAt: new Date(),
      },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: ghost.id,
        actorAStrikes: 0,
        actorBId: shownUp.id,
        actorBStrikes: 0,
        actorBCharacter: "Villager",
      },
    });

    await cancelMatch(shownUp.id, match.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: shownUp.id } });
    expect(updated.cancelCount).toBe(CANCEL_SUSPEND_MIN_CANCELS - 1);
    expect(updated.status).toBe(UserStatus.ACTIVE);
  });

  // A wired claim is only cleared by cancels that actually counted.
  it("keeps a wired claim through an uncounted cancel", async () => {
    const shownUp = await createTestUser({ cancelCount: 4, gamesPlayed: 11, wiredConnection: true });
    const ghost = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: shownUp.id,
        player2Id: ghost.id,
        status: MatchStatus.PENDING_REPORT,
        createdAt: PAST_GRACE_PERIOD,
        expiresAt: new Date(),
      },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: shownUp.id,
        actorAStrikes: 1,
        actorBId: ghost.id,
        actorBStrikes: 0,
        struckStages: ["Battlefield"],
      },
    });

    await cancelMatch(shownUp.id, match.id);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: shownUp.id } });
    expect(updated.wiredConnection).toBe(true);
    expect(updated.cancelCount).toBe(4);
  });
});

describe("hasOpponentEngaged", () => {
  it("returns false for a match with no game, comments, or room code", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    expect(await hasOpponentEngaged(match.id, p2.id)).toBe(false);
  });

  it("returns false when the opponent has only set the room code", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: p1.id,
        player2Id: p2.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
        roomCode: "ABC123",
        roomCodeSetById: p2.id,
      },
    });

    expect(await hasOpponentEngaged(match.id, p2.id)).toBe(false);
  });
});

describe("surrenderMatch", () => {
  it("applies Elo as a loss for the surrendering player and a win for the opponent", async () => {
    const surrenderer = await createTestUser({ rating: 1500, gamesPlayed: 10 });
    const opponent = await createTestUser({ rating: 1500, gamesPlayed: 10 });
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: surrenderer.id,
        player2Id: opponent.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await surrenderMatch(surrenderer.id, match.id);

    const updatedMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updatedMatch.status).toBe(MatchStatus.CONFIRMED);
    expect(updatedMatch.confirmationMethod).toBe(ConfirmationMethod.SURRENDER);
    expect(updatedMatch.reportedWinnerId).toBe(opponent.id);
    expect(updatedMatch.reportedById).toBe(surrenderer.id);

    const updatedSurrenderer = await prisma.user.findUniqueOrThrow({ where: { id: surrenderer.id } });
    const updatedOpponent = await prisma.user.findUniqueOrThrow({ where: { id: opponent.id } });
    expect(updatedSurrenderer.rating).toBeLessThan(1500);
    expect(updatedOpponent.rating).toBeGreaterThan(1500);
    // A surrender is a real result, not a free dodge — it shouldn't feed the
    // cancelCount-based warning/suspend machinery on top of the Elo hit.
    expect(updatedSurrenderer.cancelCount).toBe(0);
  });

  it("allows surrendering even after a game has been decided (unlike cancelMatch)", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        winnerId: p1.id,
      },
    });

    await surrenderMatch(p2.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.CONFIRMED);
    expect(updated.reportedWinnerId).toBe(p1.id);
  });

  it("rejects a non-participant", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const outsider = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await expect(surrenderMatch(outsider.id, match.id)).rejects.toThrow(/not a participant/i);
  });
});

// The third branch of nextRatingStates: a Smashmate season, which is Elo with
// a flat K rather than the tapering one the ELO branch uses.
describe("applyEloAndConfirm — Smashmate season", () => {
  async function startSmashmateSeason() {
    return prisma.season.create({ data: { name: "1期", algorithm: RatingAlgorithm.SMASHMATE } });
  }

  async function rateOneSet(winnerRating: number, loserRating: number, gamesPlayed: number) {
    const winner = await createTestUser({ rating: winnerRating, gamesPlayed });
    const loser = await createTestUser({ rating: loserRating, gamesPlayed });
    const match = await prisma.ratingMatch.create({
      data: { player1Id: winner.id, player2Id: loser.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, winner.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: winner.id,
        reporterId: winner.id,
      }),
    );
    return prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
  }

  it("moves exactly 16 between two 1500s, the number Smashmate players know", async () => {
    await startSmashmateSeason();
    const rated = await rateOneSet(1500, 1500, 20);
    expect(rated.player1RatingAfter).toBe(1516);
    expect(rated.player2RatingAfter).toBe(1484);
  });

  it("moves the same 16 for a player on their very first set", async () => {
    await startSmashmateSeason();
    // An ELO season would give this player K=40 and a swing of 20.
    const rated = await rateOneSet(1500, 1500, 0);
    expect(rated.player1RatingAfter).toBe(1516);
    expect(rated.player2RatingAfter).toBe(1484);
  });

  it("keeps ratings whole, unlike Glicko-2", async () => {
    await startSmashmateSeason();
    const rated = await rateOneSet(1537, 1491, 12);
    expect(rated.player1RatingAfter! % 1).toBe(0);
    expect(rated.player2RatingAfter! % 1).toBe(0);
  });

  it("caps a huge upset at 30, where Glicko-2 would not", async () => {
    await startSmashmateSeason();
    const rated = await rateOneSet(1000, 2500, 0);
    expect(rated.player1RatingAfter! - rated.player1RatingBefore!).toBe(30);
  });
});

describe("requestMutualCancel", () => {
  it("does nothing when only one side has requested", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await requestMutualCancel(p1.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.PENDING_REPORT);
    expect(updated.player1CancelRequestedAt).not.toBeNull();
    expect(updated.player2CancelRequestedAt).toBeNull();
  });

  it("cancels once both sides have requested", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await requestMutualCancel(p1.id, match.id);
    await requestMutualCancel(p2.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.CANCELLED);
  });

  it("rejects a non-participant", async () => {
    const outsider = await createTestUser();
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await expect(requestMutualCancel(outsider.id, match.id)).rejects.toThrow(/participant/i);
  });

  // The actual incident this fixes: the eventual winner asked to cancel
  // right at the start, the opponent declined (in chat) and they played the
  // whole set out, ending 3-1 for the asker — but the request was never
  // withdrawn, so the opponent later clicked "Agree to Cancel" on that same
  // stale request to void a set they'd already lost. A decided game should
  // clear any pending request (see progressSet), so by the time a game's
  // been won this way there's nothing left to accept.
  it("doesn't let a stale pre-match request be accepted after a game has since been decided", async () => {
    const asker = await createTestUser();
    const opponent = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: asker.id, player2Id: opponent.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: asker.id,
        actorAStrikes: 1,
        actorBId: opponent.id,
        actorBStrikes: 2,
        finalStage: "Battlefield",
      },
    });

    // Asker requests cancel before anything's happened; opponent declines
    // (never agrees) and the set is played out normally instead.
    await requestMutualCancel(asker.id, match.id);
    await reportGameResult(asker.id, match.id, 1, true);
    await reportGameResult(opponent.id, match.id, 1, false);

    const afterGameOne = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(afterGameOne.player1CancelRequestedAt).toBeNull();

    // Opponent, now down in the set, tries to accept the old request.
    await requestMutualCancel(opponent.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).not.toBe(MatchStatus.CANCELLED);
    expect(updated.player2CancelRequestedAt).not.toBeNull();
  });
});

describe("adminForceConfirmMatch", () => {
  it("closes out a match with no game data at all and applies Elo", async () => {
    const p1 = await createTestUser({ rating: 1500 });
    const p2 = await createTestUser({ rating: 1500 });
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await adminForceConfirmMatch(match.id, p1.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.CONFIRMED);
    expect(updated.confirmationMethod).toBe(ConfirmationMethod.ADMIN_RESOLVED);
    expect(updated.player1RatingAfter).toBeGreaterThan(updated.player1RatingBefore!);
    // getPlayerMatchHistory's win/loss badge and rivals record key off this —
    // a real production bug had the rating apply correctly while this stayed
    // null, showing the winner as a loss on their own profile.
    expect(updated.reportedWinnerId).toBe(p1.id);
  });

  it("closes out a match that already expired with no report from either side", async () => {
    const p1 = await createTestUser({ rating: 1500 });
    const p2 = await createTestUser({ rating: 1500 });
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.EXPIRED, expiresAt: new Date() },
    });

    await adminForceConfirmMatch(match.id, p2.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.status).toBe(MatchStatus.CONFIRMED);
  });

  it("rejects a match that's already confirmed", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createConfirmedMatch(p1.id, p2.id);

    await expect(adminForceConfirmMatch(match.id, p2.id)).rejects.toThrow(/already closed out/i);
  });

  it("rejects a cancelled match", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.CANCELLED, expiresAt: new Date() },
    });

    await expect(adminForceConfirmMatch(match.id, p1.id)).rejects.toThrow(/already closed out/i);
  });

  it("rejects a winnerId that isn't one of the two players", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const outsider = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: { player1Id: p1.id, player2Id: p2.id, status: MatchStatus.PENDING_REPORT, expiresAt: new Date() },
    });

    await expect(adminForceConfirmMatch(match.id, outsider.id)).rejects.toThrow(/one of the two players/i);
  });
});

describe("leaveMatch", () => {
  async function createConfirmedMatch() {
    const player1 = await createTestUser();
    const player2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: player1.id,
        player2Id: player2.id,
        status: MatchStatus.CONFIRMED,
        confirmedAt: new Date(),
        expiresAt: new Date(),
      },
    });
    return { player1, player2, match };
  }

  it("marks player1's own leftAt and leaves player2's untouched", async () => {
    const { player1, match } = await createConfirmedMatch();

    await leaveMatch(player1.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.player1LeftAt).not.toBeNull();
    expect(updated.player2LeftAt).toBeNull();
  });

  it("marks player2's own leftAt and leaves player1's untouched", async () => {
    const { player2, match } = await createConfirmedMatch();

    await leaveMatch(player2.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.player2LeftAt).not.toBeNull();
    expect(updated.player1LeftAt).toBeNull();
  });

  it("throws for a user who isn't a participant in the match", async () => {
    const { match } = await createConfirmedMatch();
    const outsider = await createTestUser();

    await expect(leaveMatch(outsider.id, match.id)).rejects.toThrow("Not a participant in this match");
  });

  it("is idempotent — leaving twice keeps the original timestamp", async () => {
    const { player1, match } = await createConfirmedMatch();

    await leaveMatch(player1.id, match.id);
    const afterFirst = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });

    await leaveMatch(player1.id, match.id);
    const afterSecond = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });

    expect(afterSecond.player1LeftAt?.getTime()).toBe(afterFirst.player1LeftAt?.getTime());
  });

  it("clears a previously-set rematch request when leaving", async () => {
    const { player1, match } = await createConfirmedMatch();
    await requestRematch(player1.id, match.id);

    await leaveMatch(player1.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.player1RematchRequestedAt).toBeNull();
  });
});

describe("requestRematch", () => {
  async function createConfirmedMatch() {
    const player1 = await createTestUser();
    const player2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: player1.id,
        player2Id: player2.id,
        status: MatchStatus.CONFIRMED,
        confirmedAt: new Date(),
        expiresAt: new Date(),
      },
    });
    return { player1, player2, match };
  }

  it("throws for a user who isn't a participant in the match", async () => {
    const { match } = await createConfirmedMatch();
    const outsider = await createTestUser();

    await expect(requestRematch(outsider.id, match.id)).rejects.toThrow("Not a participant in this match");
  });

  it("throws for a match that hasn't finished", async () => {
    const player1 = await createTestUser();
    const player2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: player1.id,
        player2Id: player2.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await expect(requestRematch(player1.id, match.id)).rejects.toThrow("This match hasn't finished yet");
  });

  it("throws if the caller has already left", async () => {
    const { player1, match } = await createConfirmedMatch();
    await leaveMatch(player1.id, match.id);

    await expect(requestRematch(player1.id, match.id)).rejects.toThrow("You've left this match");
  });

  it("only records the first request when the opponent hasn't asked yet", async () => {
    const { player1, match } = await createConfirmedMatch();

    await requestRematch(player1.id, match.id);

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.player1RematchRequestedAt).not.toBeNull();
    expect(updated.player2RematchRequestedAt).toBeNull();

    const newMatches = await prisma.ratingMatch.count({
      where: { player1Id: player1.id, id: { not: match.id } },
    });
    expect(newMatches).toBe(0);
  });

  it("is idempotent — requesting twice doesn't error or change the timestamp", async () => {
    const { player1, match } = await createConfirmedMatch();

    await requestRematch(player1.id, match.id);
    const afterFirst = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });

    await requestRematch(player1.id, match.id);
    const afterSecond = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });

    expect(afterSecond.player1RematchRequestedAt?.getTime()).toBe(afterFirst.player1RematchRequestedAt?.getTime());
  });

  it("creates a fresh paired match once both players have requested", async () => {
    const { player1, player2, match } = await createConfirmedMatch();

    await requestRematch(player1.id, match.id);
    await requestRematch(player2.id, match.id);

    const newMatch = await prisma.ratingMatch.findFirstOrThrow({
      where: { id: { not: match.id }, player1Id: player1.id, player2Id: player2.id },
    });
    expect(newMatch.status).toBe(MatchStatus.PENDING_REPORT);
    expect(newMatch.pairingMethod).toBe(PairingMethod.REMATCH);

    const entries = await prisma.ratingLobbyEntry.findMany({
      where: { userId: { in: [player1.id, player2.id] }, status: LobbyEntryStatus.PAIRED },
    });
    const newEntries = entries.filter((e) => e.matchId === newMatch.id || e.pairedEntryId !== null);
    expect(newEntries.length).toBeGreaterThanOrEqual(1);
  });

  // Regression test for the rematch half of the double-booking bug: the
  // ended-match card shows both "Find Match" and the rematch button, so a
  // player can requeue (live WAITING entry) and still accept a rematch. The
  // rematch used to be created anyway, leaving that WAITING entry in the
  // pairing pool for the sweep/poll to book into a second live match on top
  // of the rematch.
  it("doesn't create a rematch if either player has already requeued", async () => {
    const { player1, player2, match } = await createConfirmedMatch();

    // player2 requeued instead of waiting on the rematch.
    await prisma.ratingLobbyEntry.create({
      data: { userId: player2.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });

    await requestRematch(player1.id, match.id);
    await requestRematch(player2.id, match.id);

    const newMatches = await prisma.ratingMatch.count({
      where: { player1Id: player1.id, player2Id: player2.id, id: { not: match.id } },
    });
    expect(newMatches).toBe(0);
  });

  // Regression test: a player who was practicing in the original match
  // (banning their own main, results kept off their real rating) expects a
  // rematch to keep behaving the same way — createDirectMatch used to
  // always default both sides to non-practice regardless of what the
  // original match had, silently putting a practice-mode player's rematch
  // onto their real ladder rating.
  it("carries over each side's practicing flag from the original match", async () => {
    const player1 = await createTestUser();
    const player2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: player1.id,
        player2Id: player2.id,
        status: MatchStatus.CONFIRMED,
        confirmedAt: new Date(),
        expiresAt: new Date(),
        player1IsPracticing: true,
        player2IsPracticing: false,
      },
    });

    await requestRematch(player1.id, match.id);
    await requestRematch(player2.id, match.id);

    const newMatch = await prisma.ratingMatch.findFirstOrThrow({
      where: { id: { not: match.id }, player1Id: player1.id, player2Id: player2.id },
    });
    expect(newMatch.player1IsPracticing).toBe(true);
    expect(newMatch.player2IsPracticing).toBe(false);
  });

  it("doesn't create a new match if the opponent already left", async () => {
    const { player1, player2, match } = await createConfirmedMatch();
    await requestRematch(player1.id, match.id);
    await leaveMatch(player2.id, match.id);

    // player2 left, so they can no longer request — simulate the mutual
    // condition failing by having player1's own request just sit unmatched.
    const newMatches = await prisma.ratingMatch.count({
      where: { player1Id: player1.id, player2Id: player2.id, id: { not: match.id } },
    });
    expect(newMatches).toBe(0);
  });

  it("doesn't create a new match if the players are blocked either-way", async () => {
    const { player1, player2, match } = await createConfirmedMatch();
    await blockUser(player2.id, player1.id);

    await requestRematch(player1.id, match.id);
    await requestRematch(player2.id, match.id);

    const newMatches = await prisma.ratingMatch.count({
      where: { player1Id: player1.id, player2Id: player2.id, id: { not: match.id } },
    });
    expect(newMatches).toBe(0);
  });

  // Regression test: a player could request/accept a rematch on an old
  // finished match while also having queued for and been paired with an
  // unrelated third player in the meantime (e.g. via the general "Search
  // new opponent" queue) — accepting the stale rematch would silently give
  // them a second simultaneous live match, and getActiveLobbyEntry would
  // start showing whichever one is newest, yanking them out of the other.
  it("doesn't create a new match if the requester already has an unresolved match elsewhere", async () => {
    const { player1, player2, match } = await createConfirmedMatch();
    const stranger = await createTestUser();
    await requestRematch(player1.id, match.id);

    await prisma.ratingMatch.create({
      data: {
        player1Id: player1.id,
        player2Id: stranger.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await requestRematch(player2.id, match.id);

    const newMatches = await prisma.ratingMatch.count({
      where: { player1Id: player1.id, player2Id: player2.id, id: { not: match.id } },
    });
    expect(newMatches).toBe(0);
  });

  it("doesn't create a new match if the accepter already has an unresolved match elsewhere", async () => {
    const { player1, player2, match } = await createConfirmedMatch();
    const stranger = await createTestUser();
    await requestRematch(player1.id, match.id);

    await prisma.ratingMatch.create({
      data: {
        player1Id: player2.id,
        player2Id: stranger.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });

    await requestRematch(player2.id, match.id);

    const newMatches = await prisma.ratingMatch.count({
      where: { player1Id: player1.id, player2Id: player2.id, id: { not: match.id } },
    });
    expect(newMatches).toBe(0);
  });
});

// A set that moves nobody is the one thing a ladder cannot report. Glicko-2
// narrows a settled rating (low RD) by fractions of a point against a far-off
// opponent, and the number players see is rounded — so 213 confirmed sides had
// already been recorded with a change of 0 by 2026-11-02. Both sides must move
// by at least MIN_RATING_DELTA in the direction the result implies.
describe("every rated set moves both ratings by at least 1", () => {
  async function ratedSet(
    algorithm: RatingAlgorithm,
    winnerAttrs: Record<string, unknown>,
    loserAttrs: Record<string, unknown>,
  ) {
    await prisma.season.create({ data: { name: `Season ${algorithm} ${Math.random()}`, algorithm } });
    const winner = await createTestUser(winnerAttrs);
    const loser = await createTestUser(loserAttrs);
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: winner.id,
        player2Id: loser.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
      },
    });
    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, winner.id, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId: winner.id,
        reporterId: winner.id,
      }),
    );
    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    return {
      winnerBefore: updated.player1RatingBefore!,
      winnerAfter: updated.player1RatingAfter!,
      loserBefore: updated.player2RatingBefore!,
      loserAfter: updated.player2RatingAfter!,
    };
  }

  // The production shape: both ratings settled (low RD), a 900-point gap, and
  // the favorite wins — the case that used to compute to under half a point.
  it("Glicko-2: a settled favorite beating a far weaker player still moves both", async () => {
    const r = await ratedSet(
      RatingAlgorithm.GLICKO2,
      { rating: 1900, gamesPlayed: 200, ratingDeviation: 40, ratingVolatility: 0.04 },
      { rating: 1000, gamesPlayed: 200, ratingDeviation: 40, ratingVolatility: 0.04 },
    );
    expect(r.winnerAfter - r.winnerBefore).toBeGreaterThanOrEqual(1);
    expect(r.loserBefore - r.loserAfter).toBeGreaterThanOrEqual(1);
    // And the rounded numbers players read actually differ, which is the
    // symptom that was reported.
    expect(Math.round(r.winnerAfter)).not.toBe(Math.round(r.winnerBefore));
    expect(Math.round(r.loserAfter)).not.toBe(Math.round(r.loserBefore));
  });

  it("Glicko-2: an ordinary even set is untouched by the floor", async () => {
    const r = await ratedSet(
      RatingAlgorithm.GLICKO2,
      { rating: 1500, gamesPlayed: 50, ratingDeviation: 100 },
      { rating: 1500, gamesPlayed: 50, ratingDeviation: 100 },
    );
    expect(r.winnerAfter - r.winnerBefore).toBeGreaterThan(5);
    expect(r.loserBefore - r.loserAfter).toBeGreaterThan(5);
  });

  it("Elo: a huge favorite's win moves the loser too, not just the winner", async () => {
    const r = await ratedSet(
      RatingAlgorithm.ELO,
      { rating: 2200, gamesPlayed: 200 },
      { rating: 1200, gamesPlayed: 200 },
    );
    expect(r.winnerAfter - r.winnerBefore).toBeGreaterThanOrEqual(1);
    expect(r.loserBefore - r.loserAfter).toBeGreaterThanOrEqual(1);
  });

  it("Smashmate: same floor on the losing side", async () => {
    const r = await ratedSet(
      RatingAlgorithm.SMASHMATE,
      { rating: 2200, gamesPlayed: 200 },
      { rating: 1200, gamesPlayed: 200 },
    );
    expect(r.winnerAfter - r.winnerBefore).toBeGreaterThanOrEqual(1);
    expect(r.loserBefore - r.loserAfter).toBeGreaterThanOrEqual(1);
  });
});

// The chain is keyed on the pair's recent history, not on how the match was
// created — a queue (AUTO) or manual match continues a run just like the
// rematch button, so requeueing the same opponent is damped too. Only recency
// bounds a run, not strict alternation: an opponent either of them faced in
// between doesn't reset it. History older than REMATCH_CHAIN_WINDOW_MS (24h)
// starts a fresh run.
describe("rematch chain — recent opponent history", () => {
  async function startEloSeason() {
    await prisma.season.create({ data: { name: "Elo Season", algorithm: RatingAlgorithm.ELO } });
  }

  async function confirmedMatchBetween(
    winnerId: string,
    loserId: string,
    opts: { pairingMethod?: PairingMethod; mode?: MatchMode; confirmedAt?: Date } = {},
  ) {
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: winnerId,
        player2Id: loserId,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
        pairingMethod: opts.pairingMethod ?? PairingMethod.AUTO,
        mode: opts.mode ?? MatchMode.STANDARD,
        reportedWinnerId: winnerId,
        reportedById: winnerId,
        reportedAt: new Date(),
      },
    });
    await prisma.$transaction((tx) =>
      applyEloAndConfirm(tx, match, winnerId, ConfirmationMethod.SELF_CONFIRMED, {
        winnerId,
        reporterId: winnerId,
      }),
    );
    if (opts.confirmedAt) {
      await prisma.ratingMatch.update({ where: { id: match.id }, data: { confirmedAt: opts.confirmedAt } });
    }
    return prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
  }

  // Elo delta for `fromRating` beating `opponentRating`, scaled by `weight`,
  // rounded the way nextRatingStates rounds an Elo rating.
  function gainAt(fromRating: number, opponentRating: number, games: number, weight: number) {
    const live = kFactor(games) * (1 - expectedScore(fromRating, opponentRating));
    return Math.round(fromRating + live * weight) - fromRating;
  }

  it("damps the second consecutive set against the same opponent, even for a queue (AUTO) pairing", async () => {
    await startEloSeason();
    const winner = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const loser = await createTestUser({ rating: 1500, gamesPlayed: 20 });

    await confirmedMatchBetween(winner.id, loser.id, { pairingMethod: PairingMethod.AUTO });
    const second = await confirmedMatchBetween(winner.id, loser.id, { pairingMethod: PairingMethod.AUTO });

    const before = second.player1RatingBefore!;
    const opponentBefore = second.player2RatingBefore!;
    const actual = Math.round(second.player1RatingAfter! - before);

    // games is 21 by the second set (match one already counted).
    expect(actual).toBe(gainAt(before, opponentBefore, 21, REMATCH_COMPOUNDING_FACTOR));
    // And strictly below what a full-value, unchained set would pay.
    expect(actual).toBeLessThan(gainAt(before, opponentBefore, 21, 1));
  });

  it("treats a set older than 24h as a fresh start, not a chain", async () => {
    await startEloSeason();
    const winner = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const loser = await createTestUser({ rating: 1500, gamesPlayed: 20 });

    await confirmedMatchBetween(winner.id, loser.id, {
      pairingMethod: PairingMethod.AUTO,
      confirmedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });
    const second = await confirmedMatchBetween(winner.id, loser.id, { pairingMethod: PairingMethod.AUTO });

    const before = second.player1RatingBefore!;
    const opponentBefore = second.player2RatingBefore!;
    const actual = Math.round(second.player1RatingAfter! - before);

    // Outside the window: the full live delta, no 0.75x weighting.
    expect(actual).toBe(gainAt(before, opponentBefore, 21, 1));
  });

  it("does not chain across a different mode (standard then randitto)", async () => {
    await startEloSeason();
    const winner = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const loser = await createTestUser({ rating: 1500, gamesPlayed: 20 });

    await confirmedMatchBetween(winner.id, loser.id, {
      pairingMethod: PairingMethod.AUTO,
      mode: MatchMode.STANDARD,
    });
    const randitto = await confirmedMatchBetween(winner.id, loser.id, {
      pairingMethod: PairingMethod.AUTO,
      mode: MatchMode.RANDITTO,
    });

    // The randitto ladder is untouched by the standard set, so this is both the
    // track's first game and the pair's first randitto set — no chain.
    const before = randitto.player1RatingBefore!;
    const opponentBefore = randitto.player2RatingBefore!;
    const actual = Math.round(randitto.player1RatingAfter! - before);

    expect(before).toBe(1500);
    expect(actual).toBe(gainAt(before, opponentBefore, 0, 1));
  });

  it("chains non-consecutive sets as long as they are within 24h", async () => {
    await startEloSeason();
    const winner = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const loser = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const stranger1 = await createTestUser({ rating: 1500, gamesPlayed: 20 });
    const stranger2 = await createTestUser({ rating: 1500, gamesPlayed: 20 });

    await confirmedMatchBetween(winner.id, loser.id, { pairingMethod: PairingMethod.AUTO });
    // Each plays someone else in between — under the old "consecutive" rule this
    // alone would end the run.
    await confirmedMatchBetween(winner.id, stranger1.id, { pairingMethod: PairingMethod.AUTO });
    await confirmedMatchBetween(loser.id, stranger2.id, { pairingMethod: PairingMethod.AUTO });

    const gamesBefore = (await prisma.user.findUniqueOrThrow({ where: { id: winner.id } })).gamesPlayed;
    const second = await confirmedMatchBetween(winner.id, loser.id, { pairingMethod: PairingMethod.AUTO });

    const before = second.player1RatingBefore!;
    const opponentBefore = second.player2RatingBefore!;
    const actual = Math.round(second.player1RatingAfter! - before);

    // Still the pair's 2nd win, so 0.75x — the intervening matches don't reset it.
    expect(actual).toBe(gainAt(before, opponentBefore, gamesBefore, REMATCH_COMPOUNDING_FACTOR));
    expect(actual).toBeLessThan(gainAt(before, opponentBefore, gamesBefore, 1));
  });
});
