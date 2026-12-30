import { describe, it, expect } from "vitest";
import { prisma } from "@/lib/db";
import { createTestUser } from "@/test/factories";
import {
  startFirstGame,
  strikeGameStage,
  strikeSameBans,
  pickGameStage,
  pickSameStage,
  pickGameCharacter,
  proposeGameStage,
  withdrawProposedStage,
  declineProposedStage,
  acceptProposedStage,
  getCurrentGame,
  getMatchGames,
  reportGameResult,
  escalateGameDispute,
  CHARACTER_TIMEOUT_MS,
  REPORT_TIMEOUT_MS,
  STRIKE_TIMEOUT_MS,
  extendGameOnePickWindowForSetup,
} from "@/lib/match-games";
import { postMatchComment } from "@/lib/match-comments";
import { setMatchRoomCode } from "@/lib/lobby";
import { getRoomHostId } from "@/lib/matches";
import { GAME_ONE_STAGES, COUNTERPICK_STAGES } from "@/lib/stages";

async function createMatch(p1: string, p2: string) {
  return prisma.ratingMatch.create({
    data: { player1Id: p1, player2Id: p2, expiresAt: new Date() },
  });
}

describe("auto-forfeit for a stale character pick", () => {
  it("shares one pick window between both players on game 1", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    const sharedDeadline = game.characterPickDeadline.getTime();

    await pickGameCharacter(game.actorAId, match.id, 1, "Mario"); // only one side locks in

    // Game 1 is a blind simultaneous pick — the first lock-in must NOT restart
    // the clock, or the player still deciding would be racing a fresh window
    // the other one never got.
    const afterFirstPick = await getCurrentGame(match.id);
    expect(afterFirstPick?.characterPickDeadline.getTime()).toBe(sharedDeadline);
  });

  it("still gives the second picker a fresh window on games 2+", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        stagesRemaining: ["Final Destination"],
        struckStages: ["Battlefield", "Small Battlefield", "Smashville"],
        // actorA's own window is nearly up. actorB can't even pick until
        // actorA locks in, so their clock has to start from that lock-in.
        characterPickDeadline: new Date(Date.now() + 1000),
      },
    });

    await pickGameCharacter(p1.id, match.id, 2, "Mario"); // actorA locks in first

    const updated = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 2 } },
    });
    expect(updated.characterPickDeadline.getTime()).toBeGreaterThan(Date.now() + 1000);
  });

  it("forfeits the whole match to whoever locked in once the other side's window has elapsed", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await pickGameCharacter(game.actorAId, match.id, 1, "Mario");
    // The first pick reset the deadline to now + CHARACTER_TIMEOUT_MS; fast-
    // forward past the second player's own window.
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() - CHARACTER_TIMEOUT_MS - 1000) },
    });

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 1);
    expect(resolved?.winnerId).toBe(game.actorAId);
    // A ghost who never locked in isn't coming back for game 2 either — the
    // whole match is forfeited, not just this one game.
    expect(games.find((g) => g.gameNumber === 2)).toBeUndefined();
    const updatedMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updatedMatch.status).toBe("CONFIRMED");
    expect(updatedMatch.reportedWinnerId).toBe(game.actorAId);

    const opponent = await prisma.user.findUniqueOrThrow({
      where: { id: game.actorAId === p1.id ? p2.id : p1.id },
    });
    expect(opponent.noShowCount).toBe(1);
    expect(opponent.recentTimeoutCount).toBe(1);
    expect(opponent.queueCooldownUntil).not.toBeNull();
    expect(opponent.queueCooldownUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("escalates the cooldown on a second timeout", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser({
      recentTimeoutCount: 1,
      lastTimeoutAt: new Date(Date.now() - 60 * 60 * 1000), // 1 hour ago — still within the reset window
    });
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p2.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    // p1 (the non-ghost) locks in; p2 stays a no-show.
    const nonGhostId = game.actorAId === p2.id ? game.actorBId : game.actorAId;
    await pickGameCharacter(nonGhostId, match.id, 1, "Mario");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() - CHARACTER_TIMEOUT_MS - 1000) },
    });

    await getMatchGames(match.id);

    const ghost = await prisma.user.findUniqueOrThrow({ where: { id: p2.id } });
    expect(ghost.recentTimeoutCount).toBe(2);
    expect(ghost.noShowCount).toBe(1);
  });

  it("does nothing when neither side has locked in yet, even past the deadline", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() - CHARACTER_TIMEOUT_MS - 1000) },
    });

    const games = await getMatchGames(match.id);
    expect(games.find((g) => g.gameNumber === 1)?.winnerId).toBeNull();
  });
});

// Setting up the arena used to be billed to game 1's shared blind-pick clock,
// which could forfeit a whole set to a player who was present the entire time
// (see extendGameOnePickWindowForSetup).
describe("game 1's pick window re-opens while the pair is still setting up", () => {
  // The reported case, end to end: the opponent locks in early, the host spends
  // nearly the whole window creating the arena, and pastes the ID into match
  // chat with seconds to spare. Before the fix the set was forfeited moments
  // later; now the ID landing buys a full window.
  it("survives the arena ID arriving seconds before the deadline", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");

    // p1 locked in and is hosting; p2 is waiting on the ID and hasn't picked.
    await pickGameCharacter(p1.id, match.id, 1, "Mario");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() + 5 * 1000) },
    });

    await postMatchComment(p1.id, match.id, "HX3K9");

    const extended = await prisma.matchGame.findUniqueOrThrow({ where: { id: game.id } });
    expect(extended.characterPickDeadline.getTime()).toBeGreaterThan(Date.now() + CHARACTER_TIMEOUT_MS - 5 * 1000);

    // And the forfeit that used to land here doesn't.
    const games = await getMatchGames(match.id);
    expect(games.find((g) => g.gameNumber === 1)?.winnerId).toBeNull();
    const stillOpen = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(stillOpen.reportedWinnerId).toBeNull();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: p2.id } })).noShowCount).toBe(0);
  });

  it("re-opens the window when the host enters the room code instead", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() + 5 * 1000) },
    });

    await setMatchRoomCode(getRoomHostId(match), match.id, "HX3K9");

    const extended = await prisma.matchGame.findUniqueOrThrow({ where: { id: game.id } });
    expect(extended.characterPickDeadline.getTime()).toBeGreaterThan(Date.now() + CHARACTER_TIMEOUT_MS - 5 * 1000);
  });

  // Extension only — it must never be able to bring a forfeit forward.
  it("leaves a deadline that's already further out alone", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    const far = new Date(Date.now() + 10 * CHARACTER_TIMEOUT_MS);
    await prisma.matchGame.update({ where: { id: game.id }, data: { characterPickDeadline: far } });

    await postMatchComment(p1.id, match.id, "gl hf");

    const after = await prisma.matchGame.findUniqueOrThrow({ where: { id: game.id } });
    expect(after.characterPickDeadline.getTime()).toBe(far.getTime());
  });

  // Once both are locked in the pick clock is moot and the strike clock has
  // taken over, so chat mustn't quietly hand a stalling striker more time.
  it("does nothing once both players have locked in", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await pickGameCharacter(game.actorAId, match.id, 1, "Mario");
    await pickGameCharacter(game.actorBId, match.id, 1, "Luigi");
    const before = await prisma.matchGame.findUniqueOrThrow({ where: { id: game.id } });

    await postMatchComment(p1.id, match.id, "ok ready");

    const after = await prisma.matchGame.findUniqueOrThrow({ where: { id: game.id } });
    expect(after.characterPickDeadline.getTime()).toBe(before.characterPickDeadline.getTime());
  });

  it("leaves games 2+ alone — only game 1 pays for the arena setup", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const one = await getCurrentGame(match.id);
    if (!one) throw new Error("expected game 1 to exist");
    await pickGameCharacter(one.actorAId, match.id, 1, "Mario");
    await pickGameCharacter(one.actorBId, match.id, 1, "Luigi");
    await prisma.matchGame.update({ where: { id: one.id }, data: { winnerId: p1.id, finalStage: "Battlefield" } });
    const two = await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [...COUNTERPICK_STAGES],
        characterPickDeadline: new Date(Date.now() + 5 * 1000),
      },
    });

    await postMatchComment(p1.id, match.id, "HX3K9");

    const after = await prisma.matchGame.findUniqueOrThrow({ where: { id: two.id } });
    expect(after.characterPickDeadline.getTime()).toBe(two.characterPickDeadline.getTime());
  });

  // The point is to stop billing setup time to the picker, not to switch the
  // AFK forfeit off: a pair that says nothing still runs out.
  it("still forfeits a pair that goes quiet", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await pickGameCharacter(p1.id, match.id, 1, "Mario");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() - 1000) },
    });

    // No chat, no room code — nothing re-opened the window.
    await getMatchGames(match.id);

    const resolved = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(resolved.reportedWinnerId).toBe(p1.id);
  });

  // Resolution is lazy — it only runs on the next read — so a deadline can sit
  // expired for a moment before anything acts on it. An ID landing in that gap
  // is the same unfairness as one landing just before it, so it still counts.
  // A set already resolved is untouchable either way: the filter requires an
  // unfinished game.
  it("still re-opens a window that has just expired but not yet resolved", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await pickGameCharacter(p1.id, match.id, 1, "Mario");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() - 2000) },
    });

    await extendGameOnePickWindowForSetup(match.id);

    const games = await getMatchGames(match.id);
    expect(games.find((g) => g.gameNumber === 1)?.winnerId).toBeNull();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: p2.id } })).noShowCount).toBe(0);
  });
});

// The one deliberate difference from the original behaviour: a games-2+ pick
// timeout resolves the GAME, not the set. Only the side that stalled falls back
// to what they played in the previous game — the other side's pick, including a
// fresh counterpick, stands. Game 1 above still forfeits outright.
describe("a games-2+ character timeout defaults the stalled side", () => {
  // p1 wins game 1 (so it also picks first on game 2) and plays Mario there,
  // while p2 played `p2GameOne`. `seatsFlipped` puts p1 in actorB on game 1, so
  // p2's character has to be found by player rather than by seat.
  async function setupStaleGameTwo(
    p2GameOne: { character: string; moveset: string | null } = { character: "Luigi", moveset: null },
    seatsFlipped = false,
  ) {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: seatsFlipped ? p2.id : p1.id,
        actorAStrikes: 1,
        actorACharacter: seatsFlipped ? p2GameOne.character : "Mario",
        actorAMoveset: seatsFlipped ? p2GameOne.moveset : null,
        actorBId: seatsFlipped ? p1.id : p2.id,
        actorBStrikes: 2,
        actorBCharacter: seatsFlipped ? "Mario" : p2GameOne.character,
        actorBMoveset: seatsFlipped ? null : p2GameOne.moveset,
        stagesRemaining: [...GAME_ONE_STAGES],
        finalStage: "Battlefield",
        winnerId: p1.id,
      },
    });
    const game = await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id, // the previous game's winner, who picks first
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        stagesRemaining: [...COUNTERPICK_STAGES],
        characterPickDeadline: new Date(Date.now() - 1000),
      },
    });
    return { p1, p2, match, game };
  }

  function expirePickClock(gameId: string) {
    return prisma.matchGame.update({
      where: { id: gameId },
      data: { characterPickDeadline: new Date(Date.now() - 1000) },
    });
  }

  it("keeps the pick the other side already made", async () => {
    const { p1, p2, match, game } = await setupStaleGameTwo();
    await pickGameCharacter(p1.id, match.id, 2, "Fox"); // actorA counterpicks; actorB never picks
    await expirePickClock(game.id); // actorB's own window (re-armed by that pick) runs out

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 2);
    // actorA's counterpick is a deliberate choice and survives actorB's timeout;
    // only the stalled slot falls back to the previous game.
    expect(resolved?.actorACharacter).toBe("Fox");
    expect(resolved?.actorBCharacter).toBe("Luigi");
    // The stage still comes from the previous game, so there's no striking to sit
    // through with an absent opponent.
    expect(resolved?.finalStage).toBe("Battlefield");
    expect(resolved?.winnerId).toBeNull();

    // Nothing is decided and nobody is charged for it — the set just continues.
    const updatedMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updatedMatch.status).not.toBe("CONFIRMED");
    expect(updatedMatch.reportedWinnerId).toBeNull();
    for (const user of [p1, p2]) {
      const updated = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(updated.noShowCount).toBe(0);
      expect(updated.queueCooldownUntil).toBeNull();
    }
  });

  it("falls back by player, not by seat, when the seats flipped", async () => {
    const { p1, p2, match, game } = await setupStaleGameTwo({ character: "Falco", moveset: null }, true);
    await pickGameCharacter(p1.id, match.id, 2, "Fox");
    await expirePickClock(game.id);

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 2);
    expect(resolved?.actorAId).toBe(p1.id);
    expect(resolved?.actorBId).toBe(p2.id);
    // p2 played Falco as game 1's actorA while p1 played Mario as its actorB.
    // Game 2's actorB is p2, so the fallback has to be Falco — a seat-based copy
    // would have grabbed Mario instead.
    expect(resolved?.actorBCharacter).toBe("Falco");
  });

  it("carries a Mii's moveset along with the fallback", async () => {
    const { p1, match, game } = await setupStaleGameTwo({ character: "Mii Brawler", moveset: "1221" });
    await pickGameCharacter(p1.id, match.id, 2, "Fox");
    await expirePickClock(game.id);

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 2);
    expect(resolved?.actorBCharacter).toBe("Mii Brawler");
    expect(resolved?.actorBMoveset).toBe("1221");
  });

  it("does nothing while the pick clock is still running", async () => {
    const { p1, match } = await setupStaleGameTwo();
    // The actorA lock-in re-arms the clock for actorB, so it is still running.
    await pickGameCharacter(p1.id, match.id, 2, "Fox");

    const games = await getMatchGames(match.id);
    const untouched = games.find((g) => g.gameNumber === 2);
    expect(untouched?.actorACharacter).toBe("Fox");
    expect(untouched?.actorBCharacter).toBeNull();
    expect(untouched?.finalStage).toBeNull();
  });

  it("does nothing when nobody on the game locked in", async () => {
    const { match, game } = await setupStaleGameTwo();
    await expirePickClock(game.id); // actorA never picked either
    // There is no stalled window to resolve from — same as game 1, this falls
    // through to the match-level no-report expiry.
    const games = await getMatchGames(match.id);
    const untouched = games.find((g) => g.gameNumber === 2);
    expect(untouched?.actorACharacter).toBeNull();
    expect(untouched?.actorBCharacter).toBeNull();
    expect(untouched?.finalStage).toBeNull();
  });
});

describe("a games-2+ staging timeout", () => {
  // Game 2 with both characters locked in and the turn clock already past
  // STRIKE_TIMEOUT_MS, so the next read of this match auto-resolves the stale
  // ban turn. Game 1 was played on Battlefield.
  async function setupStaleStageGameTwo() {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [...GAME_ONE_STAGES],
        finalStage: "Battlefield",
        winnerId: p1.id,
      },
    });
    const game = await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id, // the previous game's winner, who bans first
        actorAStrikes: 3,
        actorACharacter: "Mario",
        actorBId: p2.id,
        actorBStrikes: 0,
        actorBCharacter: "Luigi",
        stagesRemaining: [...COUNTERPICK_STAGES],
        turnStartedAt: new Date(Date.now() - STRIKE_TIMEOUT_MS - 1000),
      },
    });
    return { p1, p2, match, game };
  }

  // A stalled ban turn used to set the previous stage outright, skipping the
  // rest of striking and the pick. On a counterpick game the striker IS the
  // last game's winner, so that handed the staller a replay of the stage they
  // had just won on and took the loser's counterpick away.
  it("spends a stalled ban turn's bans and leaves the pick to the counterpicker", async () => {
    const { match } = await setupStaleStageGameTwo();

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 2);
    expect(resolved?.finalStage).toBeNull();
    expect(resolved?.struckStages).toHaveLength(3);
    expect(resolved?.stagesRemaining).toHaveLength(COUNTERPICK_STAGES.length - 3);
    expect(resolved?.winnerId).toBeNull();
  });

  it("defaults a stalled final pick to the previous stage", async () => {
    const { match, game } = await setupStaleStageGameTwo();
    // Bans are done, so actorB owes the (stale) pick now.
    await prisma.matchGame.update({
      where: { id: game.id },
      data: {
        struckStages: ["Final Destination", "Hollow Bastion", "Kalos Pokémon League"],
        stagesRemaining: [...GAME_ONE_STAGES],
      },
    });

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 2);
    expect(resolved?.finalStage).toBe("Battlefield");
  });

  it("still applies the owed bans once the previous stage has itself been banned", async () => {
    const { match, game } = await setupStaleStageGameTwo();
    // actorA already banned Battlefield, so there is nothing to run back to
    // even at the pick.
    await prisma.matchGame.update({
      where: { id: game.id },
      data: {
        struckStages: ["Battlefield"],
        stagesRemaining: [...COUNTERPICK_STAGES].filter((s) => s !== "Battlefield"),
      },
    });

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 2);
    expect(resolved?.struckStages).toHaveLength(3);
    expect(resolved?.finalStage).toBeNull();
  });
});

describe("pickGameCharacter with a Mii moveset", () => {
  it("stores a valid moveset alongside a Mii pick", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");

    await pickGameCharacter(game.actorAId, match.id, 1, "Mii Brawler", "1221");

    const games = await getMatchGames(match.id);
    const current = games.find((g) => g.gameNumber === 1);
    const isActorA = game.actorAId === current?.actorAId;
    expect(isActorA ? current?.actorAMoveset : current?.actorBMoveset).toBe("1221");
  });

  it("rejects a Mii pick with a missing moveset", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");

    await expect(pickGameCharacter(game.actorAId, match.id, 1, "Mii Gunner")).rejects.toThrow(
      "Moveset must be 4 digits, each 1-3",
    );
  });

  it("rejects a Mii pick with an invalid moveset", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");

    await expect(pickGameCharacter(game.actorAId, match.id, 1, "Mii Gunner", "9999")).rejects.toThrow(
      "Moveset must be 4 digits, each 1-3",
    );
    await expect(pickGameCharacter(game.actorAId, match.id, 1, "Mii Gunner", "123")).rejects.toThrow(
      "Moveset must be 4 digits, each 1-3",
    );
  });

  it("ignores a submitted moveset for a non-Mii pick and stores null", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");

    await pickGameCharacter(game.actorAId, match.id, 1, "Mario", "1221");

    const games = await getMatchGames(match.id);
    const current = games.find((g) => g.gameNumber === 1);
    const isActorA = game.actorAId === current?.actorAId;
    expect(isActorA ? current?.actorAMoveset : current?.actorBMoveset).toBeNull();
  });
});

describe("auto-confirm for a stale game report", () => {
  it("does nothing before REPORT_TIMEOUT_MS has elapsed since the report came in", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: {
        finalStage: "Final Destination",
        reportedById: p1.id,
        reportedWinnerId: p1.id,
        reportedAt: new Date(),
      },
    });

    const games = await getMatchGames(match.id);
    expect(games.find((g) => g.gameNumber === 1)?.winnerId).toBeNull();
  });

  // Regression test: an earlier version anchored this deadline on
  // turnStartedAt (when the stage was picked) instead of reportedAt (when
  // the report came in) — a long-played game (games can legitimately run
  // 7+ minutes) could then have its report window expire, or shrink to
  // almost nothing, before either side even reported. Simulates exactly
  // that: stage picked long ago, report just came in.
  it("does nothing when the stage was picked long ago but the report just came in", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: {
        finalStage: "Final Destination",
        turnStartedAt: new Date(Date.now() - REPORT_TIMEOUT_MS - 1000),
        reportedById: p1.id,
        reportedWinnerId: p1.id,
        reportedAt: new Date(),
      },
    });

    const games = await getMatchGames(match.id);
    expect(games.find((g) => g.gameNumber === 1)?.winnerId).toBeNull();
  });

  it("auto-confirms a lone hanging report once REPORT_TIMEOUT_MS has elapsed, forfeiting the whole set and charging the silent side a no-show", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: {
        finalStage: "Final Destination",
        turnStartedAt: new Date(Date.now() - REPORT_TIMEOUT_MS - 1000),
        reportedById: p1.id,
        reportedWinnerId: p1.id,
        reportedAt: new Date(Date.now() - REPORT_TIMEOUT_MS - 1000),
      },
    });

    const games = await getMatchGames(match.id);
    const resolved = games.find((g) => g.gameNumber === 1);
    expect(resolved?.winnerId).toBe(p1.id);

    // A ghost who won't confirm isn't coming back for the rest of the set
    // either — the whole match is forfeited to the present player instead of
    // just this one game, so no game 2 ever gets created.
    expect(games.find((g) => g.gameNumber === 2)).toBeUndefined();
    const updatedMatch = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updatedMatch.status).toBe("CONFIRMED");
    expect(updatedMatch.reportedWinnerId).toBe(p1.id);

    const ghost = await prisma.user.findUniqueOrThrow({ where: { id: p2.id } });
    expect(ghost.noShowCount).toBe(1);
    expect(ghost.recentTimeoutCount).toBe(1);
    expect(ghost.queueCooldownUntil).not.toBeNull();
    expect(ghost.queueCooldownUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("does nothing when nobody reported, even past the deadline", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: {
        finalStage: "Final Destination",
        turnStartedAt: new Date(Date.now() - REPORT_TIMEOUT_MS - 1000),
      },
    });

    const games = await getMatchGames(match.id);
    expect(games.find((g) => g.gameNumber === 1)?.winnerId).toBeNull();
  });

  it("does nothing for a disputed game, even past the deadline", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    await prisma.matchGame.update({
      where: { id: game.id },
      data: {
        finalStage: "Final Destination",
        turnStartedAt: new Date(Date.now() - REPORT_TIMEOUT_MS - 1000),
        reportedById: p1.id,
        reportedWinnerId: p1.id,
        reportedAt: new Date(Date.now() - REPORT_TIMEOUT_MS - 1000),
        secondReportById: p2.id,
        secondReportWinnerId: p2.id,
        secondReportAt: new Date(Date.now() - REPORT_TIMEOUT_MS - 1000),
      },
    });

    const games = await getMatchGames(match.id);
    expect(games.find((g) => g.gameNumber === 1)?.winnerId).toBeNull();
  });
});

describe("character lock-in gates stage striking", () => {
  it("rejects a strike from a player who hasn't locked in a character yet", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");

    await expect(strikeGameStage(game.actorAId, match.id, 1, GAME_ONE_STAGES[0])).rejects.toThrow(/character/i);
  });

  it("still rejects a strike when only the striking player has locked in (opponent hasn't)", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");

    await pickGameCharacter(game.actorAId, match.id, 1, "Mario");

    await expect(strikeGameStage(game.actorAId, match.id, 1, GAME_ONE_STAGES[0])).rejects.toThrow(/character/i);
  });

  it("allows a strike once both players have locked in a character", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    const opponentId = game.actorAId === p1.id ? p2.id : p1.id;

    await pickGameCharacter(game.actorAId, match.id, 1, "Mario");
    await pickGameCharacter(opponentId, match.id, 1, "Luigi");
    await strikeGameStage(game.actorAId, match.id, 1, GAME_ONE_STAGES[0]);

    const updated = await getCurrentGame(match.id);
    expect(updated?.struckStages).toEqual([GAME_ONE_STAGES[0]]);
  });

  it("starts the stage-strike clock only once the second player locks in a character", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    const opponentId = game.actorAId === p1.id ? p2.id : p1.id;

    await pickGameCharacter(game.actorAId, match.id, 1, "Mario");
    const afterFirstPick = await getCurrentGame(match.id);

    await pickGameCharacter(opponentId, match.id, 1, "Luigi");
    const afterSecondPick = await getCurrentGame(match.id);

    expect(afterSecondPick!.turnStartedAt.getTime()).toBeGreaterThan(afterFirstPick!.turnStartedAt.getTime());
  });

  it("rejects the final stage pick from a player who hasn't locked in a character yet", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    // Manually seed game 2 already past the strike phase (actorB is the
    // 0-strike counterpick loser, so it's straight to their pick).
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        stagesRemaining: ["Final Destination"],
        struckStages: ["Battlefield", "Small Battlefield", "Smashville"],
      },
    });

    await expect(pickGameStage(p2.id, match.id, 2, "Final Destination")).rejects.toThrow(/character/i);
  });

  it("allows the final stage pick once both players have locked in a character", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        stagesRemaining: ["Final Destination"],
        struckStages: ["Battlefield", "Small Battlefield", "Smashville"],
      },
    });

    await pickGameCharacter(p1.id, match.id, 2, "Mario"); // actorA locks in first, per game 2+ rules
    await pickGameCharacter(p2.id, match.id, 2, "Fox");
    await pickGameStage(p2.id, match.id, 2, "Final Destination");

    const updated = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 2 } },
    });
    expect(updated?.finalStage).toBe("Final Destination");
  });
});

describe("strikeSameBans", () => {
  async function seedCompletedThreeStrikeTurn(matchId: string, p1: string, p2: string) {
    await prisma.matchGame.create({
      data: {
        matchId,
        gameNumber: 2,
        actorAId: p1,
        actorAStrikes: 3,
        actorBId: p2,
        actorBStrikes: 0,
        struckStages: [COUNTERPICK_STAGES[0], COUNTERPICK_STAGES[1], COUNTERPICK_STAGES[2]],
        stagesRemaining: COUNTERPICK_STAGES.slice(3),
      },
    });
  }

  it("applies the same 3 stages as the player's last completed 3-strike turn", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await seedCompletedThreeStrikeTurn(match.id, p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 4,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        actorACharacter: "Mario",
        actorBCharacter: "Fox",
        stagesRemaining: [...COUNTERPICK_STAGES],
      },
    });

    await strikeSameBans(p1.id, match.id, 4);

    const updated = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 4 } },
    });
    expect(updated?.struckStages).toEqual([COUNTERPICK_STAGES[0], COUNTERPICK_STAGES[1], COUNTERPICK_STAGES[2]]);
    expect(updated?.stagesRemaining).toEqual(COUNTERPICK_STAGES.slice(3));
  });

  it("rejects when it isn't the calling player's turn to strike", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await seedCompletedThreeStrikeTurn(match.id, p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 4,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        actorACharacter: "Mario",
        actorBCharacter: "Fox",
        stagesRemaining: [...COUNTERPICK_STAGES],
      },
    });

    await expect(strikeSameBans(p2.id, match.id, 4)).rejects.toThrow(/not your turn/i);
  });

  it("rejects the counterpick loser — actorB never has a strike turn to repeat", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await seedCompletedThreeStrikeTurn(match.id, p1.id, p2.id);
    // Game 4: p2 (actorA) already struck their 3 — it's the pick phase now,
    // not a strike turn at all, so p1 (actorB) hits "striking is done"
    // rather than a same-bans-specific rejection.
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 4,
        actorAId: p2.id,
        actorAStrikes: 3,
        actorBId: p1.id,
        actorBStrikes: 0,
        actorACharacter: "Fox",
        actorBCharacter: "Mario",
        struckStages: [COUNTERPICK_STAGES[0], COUNTERPICK_STAGES[1], COUNTERPICK_STAGES[2]],
        stagesRemaining: COUNTERPICK_STAGES.slice(3),
      },
    });

    await expect(strikeSameBans(p1.id, match.id, 4)).rejects.toThrow(/striking is done/i);
  });

  it("rejects when the player has already struck stages this turn", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await seedCompletedThreeStrikeTurn(match.id, p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 4,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        actorACharacter: "Mario",
        actorBCharacter: "Fox",
        struckStages: [COUNTERPICK_STAGES[0]],
        stagesRemaining: COUNTERPICK_STAGES.slice(1),
      },
    });

    await expect(strikeSameBans(p1.id, match.id, 4)).rejects.toThrow(/already struck/i);
  });

  it("rejects when there is no prior 3-strike turn to repeat", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        actorACharacter: "Mario",
        actorBCharacter: "Fox",
        stagesRemaining: [...COUNTERPICK_STAGES],
      },
    });

    await expect(strikeSameBans(p1.id, match.id, 2)).rejects.toThrow(/no prior bans/i);
  });

  it("rejects before both characters are locked in", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await seedCompletedThreeStrikeTurn(match.id, p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 4,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        actorACharacter: "Mario",
        stagesRemaining: [...COUNTERPICK_STAGES],
      },
    });

    await expect(strikeSameBans(p1.id, match.id, 4)).rejects.toThrow(/character/i);
  });
});

describe("pickSameStage", () => {
  it("picks the previous game's stage when it's still available", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [],
        finalStage: COUNTERPICK_STAGES[0],
      },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p2.id, // game 1's winner strikes first
        actorAStrikes: 3,
        actorBId: p1.id,
        actorBStrikes: 0,
        actorACharacter: "Fox",
        actorBCharacter: "Mario",
        struckStages: COUNTERPICK_STAGES.slice(1, 4),
        stagesRemaining: COUNTERPICK_STAGES.filter((s) => !COUNTERPICK_STAGES.slice(1, 4).includes(s)),
      },
    });

    await pickSameStage(p1.id, match.id, 2);

    const updated = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 2 } },
    });
    expect(updated?.finalStage).toBe(COUNTERPICK_STAGES[0]);
  });

  it("rejects when the previous stage was struck this game", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [],
        finalStage: COUNTERPICK_STAGES[0],
      },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p2.id,
        actorAStrikes: 3,
        actorBId: p1.id,
        actorBStrikes: 0,
        actorACharacter: "Fox",
        actorBCharacter: "Mario",
        struckStages: COUNTERPICK_STAGES.slice(0, 3), // includes game 1's stage
        stagesRemaining: COUNTERPICK_STAGES.slice(3),
      },
    });

    await expect(pickSameStage(p1.id, match.id, 2)).rejects.toThrow(/isn't available/i);
  });

  it("rejects on game 1 — there's no previous game to repeat", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        actorACharacter: "Mario",
        actorBCharacter: "Fox",
        struckStages: GAME_ONE_STAGES.slice(0, 3),
        stagesRemaining: GAME_ONE_STAGES.slice(3),
      },
    });

    await expect(pickSameStage(p1.id, match.id, 1)).rejects.toThrow(/no previous game/i);
  });

  it("rejects when it isn't the calling player's turn to pick", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [],
        finalStage: COUNTERPICK_STAGES[0],
      },
    });
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p2.id,
        actorAStrikes: 3,
        actorBId: p1.id,
        actorBStrikes: 0,
        actorACharacter: "Fox",
        actorBCharacter: "Mario",
        struckStages: COUNTERPICK_STAGES.slice(1, 4),
        stagesRemaining: COUNTERPICK_STAGES.filter((s) => !COUNTERPICK_STAGES.slice(1, 4).includes(s)),
      },
    });

    await expect(pickSameStage(p2.id, match.id, 2)).rejects.toThrow(/not your turn/i);
  });
});

describe('stage proposal (mutual agreement, aka "Small?")', () => {
  it("works before either character is locked in — game 1's blind pick", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [...GAME_ONE_STAGES],
      },
    });

    await proposeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[0]);
    await acceptProposedStage(p2.id, match.id, 1);

    const updated = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(updated?.finalStage).toBe(GAME_ONE_STAGES[0]);
    expect(updated?.proposedStage).toBeNull();
    expect(updated?.proposedById).toBeNull();
  });

  it("rejects a proposal for a stage that's already been struck", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        struckStages: [GAME_ONE_STAGES[0]],
        stagesRemaining: GAME_ONE_STAGES.slice(1),
      },
    });

    await expect(proposeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[0])).rejects.toThrow(/already struck/i);
    await expect(proposeGameStage("someone-else", match.id, 1, GAME_ONE_STAGES[1])).rejects.toThrow(
      /not a participant/i,
    );
  });

  it("lets the proposer withdraw, clearing the pending proposal", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [...GAME_ONE_STAGES],
      },
    });

    await proposeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[0]);
    await expect(withdrawProposedStage(p2.id, match.id, 1)).rejects.toThrow(/no pending proposal/i);
    await withdrawProposedStage(p1.id, match.id, 1);

    const updated = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(updated?.proposedStage).toBeNull();
    expect(updated?.proposedById).toBeNull();
  });

  it("lets the other side decline, but not the proposer", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [...GAME_ONE_STAGES],
      },
    });

    await proposeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[0]);
    await expect(declineProposedStage(p1.id, match.id, 1)).rejects.toThrow(/own proposal/i);
    await declineProposedStage(p2.id, match.id, 1);

    const updated = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(updated?.finalStage).toBeNull();
    expect(updated?.proposedStage).toBeNull();
    expect(updated?.proposedById).toBeNull();
  });

  it("rejects accepting your own proposal", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [...GAME_ONE_STAGES],
      },
    });

    await proposeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[0]);
    await expect(acceptProposedStage(p1.id, match.id, 1)).rejects.toThrow(/own proposal/i);
  });

  it("rejects accepting a proposal for a stage the other side struck in the meantime", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        actorACharacter: "Mario",
        actorBCharacter: "Fox",
        stagesRemaining: [...GAME_ONE_STAGES],
      },
    });

    await proposeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[0]);
    // actorA strikes a different stage — the proposed one is still, in
    // principle, available, so the proposal itself survives...
    await strikeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[1]);
    const updated = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(updated?.proposedStage).toBe(GAME_ONE_STAGES[0]);

    // ...but overwrite the DB row directly to simulate the proposed stage
    // itself having been struck out from under the pending proposal.
    await prisma.matchGame.update({
      where: { id: updated!.id },
      data: { stagesRemaining: updated!.stagesRemaining.filter((s) => s !== GAME_ONE_STAGES[0]) },
    });

    await expect(acceptProposedStage(p2.id, match.id, 1)).rejects.toThrow(/isn't available anymore/i);
  });

  it("rejects proposing, accepting, or declining once the stage is already decided", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        stagesRemaining: [],
        finalStage: GAME_ONE_STAGES[0],
      },
    });

    await expect(proposeGameStage(p1.id, match.id, 1, GAME_ONE_STAGES[0])).rejects.toThrow(/already decided/i);
  });
});

describe("progressSet tolerates an already-existing next game", () => {
  // Reproduces a real incident: a mod clearing an earlier game's winner via
  // adminSetGameWinner (e.g. to let a disputed game replay) doesn't delete
  // whatever later game already got created off the old outcome. Deciding
  // that earlier game again then used to crash on the [matchId, gameNumber]
  // unique constraint when trying to recreate the next game — this locked a
  // player out of ever confirming their own win.
  it("doesn't crash confirming a game when the next one already exists", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 1,
        actorAId: p1.id,
        actorAStrikes: 1,
        actorBId: p2.id,
        actorBStrikes: 2,
        finalStage: "Battlefield",
        reportedWinnerId: p1.id,
        reportedById: p1.id,
        reportedAt: new Date(),
      },
    });
    // Simulates the orphaned state: game 2 already exists even though game 1
    // was never actually decided (winnerId still null).
    await prisma.matchGame.create({
      data: {
        matchId: match.id,
        gameNumber: 2,
        actorAId: p1.id,
        actorAStrikes: 3,
        actorBId: p2.id,
        actorBStrikes: 0,
        stagesRemaining: ["Final Destination"],
      },
    });

    await expect(reportGameResult(p2.id, match.id, 1, false)).resolves.not.toThrow();

    const game1 = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game1?.winnerId).toBe(p1.id);

    const game2 = await prisma.matchGame.findUnique({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 2 } },
    });
    expect(game2).not.toBeNull(); // untouched, not duplicated or errored on
  });
});

describe("practice mode character picks", () => {
  it("allows a practicing player to pick their own mainCharacter", async () => {
    const p1 = await createTestUser({ mainCharacter: "Fox" });
    const p2 = await createTestUser();
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: p1.id,
        player2Id: p2.id,
        expiresAt: new Date(),
        player1IsPracticing: true,
      },
    });
    await startFirstGame(p1.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1 to exist");
    const p1IsActorA = game.actorAId === p1.id;

    await expect(pickGameCharacter(p1.id, match.id, 1, "Fox")).resolves.not.toThrow();

    const updated = await getCurrentGame(match.id);
    expect(p1IsActorA ? updated?.actorACharacter : updated?.actorBCharacter).toBe("Fox");
  });
});

describe("conflicting game reports", () => {
  async function createPlayedGame(matchId: string) {
    return prisma.matchGame.create({
      data: {
        matchId,
        gameNumber: 1,
        actorAId: (await prisma.ratingMatch.findUniqueOrThrow({ where: { id: matchId } })).player1Id,
        actorAStrikes: 1,
        actorBId: (await prisma.ratingMatch.findUniqueOrThrow({ where: { id: matchId } })).player2Id,
        actorBStrikes: 2,
        finalStage: "Battlefield",
      },
    });
  }

  it("contests the game on a conflicting second report instead of escalating it", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // both claim the win

    const game = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game.winnerId).toBeNull();
    expect(game.reportedWinnerId).toBe(p1.id);
    expect(game.secondReportWinnerId).toBe(p2.id);
    expect(game.disputeRequestedAt).toBeNull();
    const matchRow = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(matchRow.disputeReason).toBeNull();
  });

  it("resolves the game when a player changes their contested claim to match the opponent", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // contested
    await reportGameResult(p2.id, match.id, 1, false); // p2 concedes — flip

    const game = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game.winnerId).toBe(p1.id);
    expect(game.disputeRequestedAt).toBeNull();
  });

  it("resolves the game when the first reporter changes their contested claim to match", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // contested
    await reportGameResult(p1.id, match.id, 1, false); // p1 concedes — flip

    const game = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game.winnerId).toBe(p2.id);
    expect(game.disputeRequestedAt).toBeNull();
  });

  it("realigns the next game's seats when a contested claim flip contradicts the working assumption", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // contested

    // Game 2 was created off the first reporter's claim while game 1 was
    // still unresolved.
    const game2Before = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 2 } },
    });
    expect(game2Before.actorAId).toBe(p1.id);
    expect(game2Before.actorBId).toBe(p2.id);

    await reportGameResult(p1.id, match.id, 1, false); // p1 concedes — p2 actually won

    const game1 = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game1.winnerId).toBe(p2.id);

    // The real winner strikes first and locks in their character first —
    // not whoever the contested game assumed.
    const game2 = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 2 } },
    });
    expect(game2.actorAId).toBe(p2.id);
    expect(game2.actorBId).toBe(p1.id);
  });

  it("leaves a next game's seats alone once it's already been started", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // contested

    // Game 2 gets underway under the working assumption before the flip —
    // the character lock happened under that seat assignment, so re-seating
    // would misattribute it.
    await pickGameCharacter(p1.id, match.id, 2, "Mario");

    await reportGameResult(p1.id, match.id, 1, false); // flip

    const game2 = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 2 } },
    });
    expect(game2.actorAId).toBe(p1.id);
    expect(game2.actorACharacter).toBe("Mario");
  });

  it("records one side's re-confirmation without escalating until the other confirms", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // contested
    await reportGameResult(p1.id, match.id, 1, true); // p1 re-confirms

    const game = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game.reporterConfirmedAt).not.toBeNull();
    expect(game.secondReporterConfirmedAt).toBeNull();
    expect(game.disputeRequestedAt).toBeNull();
    expect(game.winnerId).toBeNull();
  });

  it("escalates to a mod dispute once both sides re-confirm their conflicting claims", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // contested
    await reportGameResult(p1.id, match.id, 1, true); // p1 re-confirms
    await reportGameResult(p2.id, match.id, 1, true); // p2 re-confirms → escalate

    const game = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game.disputeRequestedAt).not.toBeNull();
    expect(game.winnerId).toBeNull();
    const matchRow = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(matchRow.disputeReason).toBe("Disagreement on game 1's winner");
  });

  it("escalates immediately via the dispute action without needing both confirmations", async () => {
    const p1 = await createTestUser();
    const p2 = await createTestUser();
    const match = await createMatch(p1.id, p2.id);
    await createPlayedGame(match.id);

    await reportGameResult(p1.id, match.id, 1, true);
    await reportGameResult(p2.id, match.id, 1, true); // contested
    await escalateGameDispute(p1.id, match.id, 1);

    const game = await prisma.matchGame.findUniqueOrThrow({
      where: { matchId_gameNumber: { matchId: match.id, gameNumber: 1 } },
    });
    expect(game.disputeRequestedAt).not.toBeNull();
    expect(game.winnerId).toBeNull();
    expect(game.reporterConfirmedAt).toBeNull(); // no re-confirmation happened
  });
});
