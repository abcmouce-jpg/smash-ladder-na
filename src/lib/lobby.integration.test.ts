import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { prisma } from "@/lib/db";
import {
  createDirectMatch,
  getActiveLobbyEntry,
  joinLobbyAndTryPair,
  notifyMatchFoundViaDiscord,
  requestChallenge,
  respondToChallengeRequest,
  retryPairForWaitingUser,
  setMatchRoomCode,
  sweepLobbyPairing,
  touchChallengeRequest,
  touchWaitingLobbyEntry,
  updateLobbyRoomCode,
} from "@/lib/lobby";
import { ChallengeRequestStatus, LobbyEntryStatus, MatchMode, UserStatus } from "@/generated/prisma/enums";
import { getRoomHostId } from "@/lib/matches";
import { startFirstGame, getCurrentGame, pickGameCharacter, CHARACTER_TIMEOUT_MS } from "@/lib/match-games";
import { blockUser } from "@/lib/blocks";
import { PairingMethod } from "@/generated/prisma/enums";
import * as pushServer from "@/lib/push-server";
import * as discordBot from "@/lib/discord-bot";
import { createTestUser } from "@/test/factories";

// lobby.ts hands its notifications to after() so they run once the response is
// sent. Outside a real request scope (which is what a test is) the real after()
// throws and the notification is deliberately skipped — running it inline here
// instead is what lets the notification test below actually exercise the
// deferred callback.
vi.mock("next/server", () => ({ after: (callback: () => unknown) => void callback() }));

// That same inline after() means every pairing test now runs the match-found
// DM. Stub the transport so tests never touch (or, with a real DISCORD_BOT_TOKEN
// in a local .env, actually DM anyone through) Discord.
beforeEach(() => {
  vi.spyOn(discordBot, "sendDiscordDM").mockResolvedValue("sent");
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createPastMatch(p1: string, p2: string, createdAt: Date) {
  return prisma.ratingMatch.create({
    data: {
      player1Id: p1,
      player2Id: p2,
      status: "CONFIRMED",
      createdAt,
      expiresAt: createdAt,
    },
  });
}

describe("joinLobbyAndTryPair", () => {
  it("rejects joining while a timeout cooldown is still active", async () => {
    const a = await createTestUser({
      region: "USA East",
      queueCooldownUntil: new Date(Date.now() + 5 * 60 * 1000),
    });

    await expect(joinLobbyAndTryPair(a.id)).rejects.toThrow(/timed out/i);

    const entries = await prisma.ratingLobbyEntry.count({ where: { userId: a.id } });
    expect(entries).toBe(0);
  });

  it("allows joining once the timeout cooldown has passed", async () => {
    const a = await createTestUser({
      region: "USA East",
      queueCooldownUntil: new Date(Date.now() - 1000),
    });

    const entry = await joinLobbyAndTryPair(a.id);
    expect(entry?.status).toBe("WAITING");
  });

  it("pairs two compatible waiting players", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });

    const first = await joinLobbyAndTryPair(a.id);
    expect(first?.status).toBe("WAITING");

    const second = await joinLobbyAndTryPair(b.id);
    expect(second?.status).toBe("PAIRED");

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match).not.toBeNull();
    expect(match?.status).toBe("PENDING_REPORT");
    expect([match?.player1Id, match?.player2Id].sort()).toEqual([a.id, b.id].sort());
  });

  it("does not pair players whose rating gap tolerance excludes each other", async () => {
    const a = await createTestUser({ region: "USA East", rating: 1500, maxRatingGap: 50 });
    const b = await createTestUser({ region: "USA East", rating: 1800 });

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match).toBeNull();

    const entries = await prisma.ratingLobbyEntry.findMany({ where: { userId: { in: [a.id, b.id] } } });
    expect(entries.every((e) => e.status === "WAITING")).toBe(true);
  });

  it("caps a provisional player's effective rating gap even with maxRatingGap left at 'any'", async () => {
    // Both default to maxRatingGap: null ("any rating"), but b is provisional
    // (gamesPlayed < PROVISIONAL_GAMES_THRESHOLD) — should still be blocked
    // from a 500-point gap despite neither explicitly restricting it.
    const a = await createTestUser({ region: "USA East", rating: 1500, gamesPlayed: 50 });
    const b = await createTestUser({ region: "USA East", rating: 2000, gamesPlayed: 2 });

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match).toBeNull();
  });

  it("still pairs a provisional player within the provisional rating-gap cap", async () => {
    const a = await createTestUser({ region: "USA East", rating: 1500, gamesPlayed: 50 });
    const b = await createTestUser({ region: "USA East", rating: 1700, gamesPlayed: 2 });

    await joinLobbyAndTryPair(a.id);
    const result = await joinLobbyAndTryPair(b.id);

    expect(result).not.toBeNull();
    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match).not.toBeNull();
  });

  it("does not cap two non-provisional players' 'any rating' gap", async () => {
    const a = await createTestUser({ region: "USA East", rating: 1500, gamesPlayed: 50 });
    const b = await createTestUser({ region: "USA East", rating: 2000, gamesPlayed: 30 });

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match).not.toBeNull();
  });

  it("does not pair players when either side has blocked the other", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    await blockUser(b.id, a.id); // b blocked a — should block pairing regardless of who queues first

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match).toBeNull();

    const entries = await prisma.ratingLobbyEntry.findMany({ where: { userId: { in: [a.id, b.id] } } });
    expect(entries.every((e) => e.status === "WAITING")).toBe(true);
  });

  it("does not pair players who played within either side's rematch cooldown", async () => {
    const a = await createTestUser({ region: "USA East", rematchCooldownHours: 24 });
    const b = await createTestUser({ region: "USA East" });
    await createPastMatch(a.id, b.id, new Date(Date.now() - 60 * 60 * 1000)); // 1h ago

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);

    const newMatch = await prisma.ratingMatch.findFirst({
      where: { player1Id: { in: [a.id, b.id] }, player2Id: { in: [a.id, b.id] }, status: "PENDING_REPORT" },
    });
    expect(newMatch).toBeNull();

    const entries = await prisma.ratingLobbyEntry.findMany({ where: { userId: { in: [a.id, b.id] } } });
    expect(entries.every((e) => e.status === "WAITING")).toBe(true);
  });

  it("pairs players again once their rematch cooldown has elapsed", async () => {
    const a = await createTestUser({ region: "USA East", rematchCooldownHours: 12 });
    const b = await createTestUser({ region: "USA East" });
    await createPastMatch(a.id, b.id, new Date(Date.now() - 13 * 60 * 60 * 1000)); // 13h ago

    await joinLobbyAndTryPair(a.id);
    const second = await joinLobbyAndTryPair(b.id);

    expect(second?.status).toBe("PAIRED");
  });

  it("does not pair when one side requires a wired opponent and the other isn't wired", async () => {
    const a = await createTestUser({ region: "USA East", requireWiredOpponent: true });
    const b = await createTestUser({ region: "USA East", wiredConnection: false });

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match).toBeNull();
  });

  it("pairs when the wired requirement is satisfied", async () => {
    const a = await createTestUser({ region: "USA East", requireWiredOpponent: true });
    const b = await createTestUser({ region: "USA East", wiredConnection: true });

    await joinLobbyAndTryPair(a.id);
    const second = await joinLobbyAndTryPair(b.id);

    expect(second?.status).toBe("PAIRED");
  });

  it("requires a region to be set before joining", async () => {
    const noRegion = await createTestUser({ region: null });
    await expect(joinLobbyAndTryPair(noRegion.id)).rejects.toThrow(/region/i);
  });

  it("carries each side's isPracticing flag onto the created match", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });

    await joinLobbyAndTryPair(a.id, true); // a is practicing
    await joinLobbyAndTryPair(b.id, false); // b is not

    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    const aIsPracticing = match.player1Id === a.id ? match.player1IsPracticing : match.player2IsPracticing;
    const bIsPracticing = match.player1Id === b.id ? match.player1IsPracticing : match.player2IsPracticing;
    expect(aIsPracticing).toBe(true);
    expect(bIsPracticing).toBe(false);
  });

  it("does not pair a practicing player with someone who opted to avoid them", async () => {
    const practicing = await createTestUser({ region: "USA East" });
    const avoider = await createTestUser({ region: "USA East", avoidPracticeOpponents: true });

    await joinLobbyAndTryPair(practicing.id, true);
    await joinLobbyAndTryPair(avoider.id, false);

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: practicing.id }, { player2Id: practicing.id }] },
    });
    expect(match).toBeNull();
  });

  it("pairs a practicing player with someone who hasn't opted to avoid them", async () => {
    const practicing = await createTestUser({ region: "USA East" });
    const notAvoiding = await createTestUser({ region: "USA East", avoidPracticeOpponents: false });

    await joinLobbyAndTryPair(practicing.id, true);
    const second = await joinLobbyAndTryPair(notAvoiding.id, false);

    expect(second?.status).toBe("PAIRED");
  });

  // A practising side is rated on its practice track, so that is the rating a
  // gap setting has to judge it by (see queueRating). The pair below is 100
  // apart on the ladder and 500 apart on the track the set would actually use —
  // matching them would hand the practising player a set against someone five
  // hundred points off the only number it moves.
  it("measures a practising opponent on their practice rating, not their ladder rating", async () => {
    const practicing = await createTestUser({
      region: "USA East",
      rating: 1900,
      gamesPlayed: 50,
      practiceRating: 1500,
      practiceGamesPlayed: 50,
    });
    const ladder = await createTestUser({ region: "USA East", rating: 2000, gamesPlayed: 50, maxRatingGap: 200 });

    await joinLobbyAndTryPair(practicing.id, true);
    await joinLobbyAndTryPair(ladder.id, false);

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: practicing.id }, { player2Id: practicing.id }] },
    });
    expect(match).toBeNull();
  });

  // The other half of the same rule, and the one the candidate pre-filter can
  // break on its own: on the ladder this practising player is 800 away and
  // would be filtered out in SQL, but on the practice track they are 100 away
  // and are exactly who the ladder player asked for.
  it("pairs a practising player whose practice rating is inside the opponent's gap", async () => {
    const practicing = await createTestUser({
      region: "USA East",
      rating: 1200,
      gamesPlayed: 50,
      practiceRating: 1900,
      practiceGamesPlayed: 50,
    });
    const ladder = await createTestUser({ region: "USA East", rating: 2000, gamesPlayed: 50, maxRatingGap: 200 });

    await joinLobbyAndTryPair(practicing.id, true);
    const second = await joinLobbyAndTryPair(ladder.id, false);

    expect(second?.status).toBe("PAIRED");
  });

  it("rejects a malformed existing room code", async () => {
    const a = await createTestUser({ region: "USA East" });
    await expect(joinLobbyAndTryPair(a.id, false, "abc")).rejects.toThrow(/room code/i);
  });

  it("makes the waiting candidate host when only they have an existing room code", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });

    await joinLobbyAndTryPair(a.id, false, "AB123");
    await joinLobbyAndTryPair(b.id, false, null);

    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match.roomCode).toBe("AB123");
    expect(match.roomCodeSetById).toBe(a.id);
  });

  it("makes the joining player host when only they have an existing room code", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });

    await joinLobbyAndTryPair(a.id, false, null);
    await joinLobbyAndTryPair(b.id, false, "CD456");

    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match.roomCode).toBe("CD456");
    expect(match.roomCodeSetById).toBe(b.id);
  });

  it("uses the last joiner's code when both sides have an existing one", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });

    await joinLobbyAndTryPair(a.id, false, "AB123");
    await joinLobbyAndTryPair(b.id, false, "CD456");

    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match.roomCode).toBe("CD456");
    expect(match.roomCodeSetById).toBe(b.id);
  });

  // Regression test for the join side of the double-booking bug: two
  // concurrent joins (two tabs, a double-fired submit) can both pass the
  // waitingEntry read above before either commits, and both create a WAITING
  // entry — the pairing paths can then book each entry into a different
  // match. The unique partial index on (userId) WHERE status = 'WAITING' is
  // the deterministic backstop: the second WAITING row is rejected at the
  // database, no matter the timing.
  it("rejects a second WAITING entry for the same player at the database level", async () => {
    const a = await createTestUser({ region: "USA East" });
    await joinLobbyAndTryPair(a.id);

    await expect(
      prisma.ratingLobbyEntry.create({
        data: { userId: a.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
      }),
    ).rejects.toMatchObject({ code: "P2002" });

    // A PAIRED row (e.g. leftover from a finished match) must NOT block a
    // fresh WAITING entry — requeueing after a set is the normal flow.
    const b = await createTestUser({ region: "USA East" });
    await prisma.ratingLobbyEntry.create({
      data: {
        userId: b.id,
        status: LobbyEntryStatus.PAIRED,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
    // Clear a's entry so b has no candidate and stays in the queue —
    // otherwise joinLobbyAndTryPair would pair b with a (both compatible),
    // which is correct behavior but not what this half of the test asserts.
    await prisma.ratingLobbyEntry.updateMany({
      where: { userId: a.id, status: LobbyEntryStatus.WAITING },
      data: { status: LobbyEntryStatus.CANCELLED },
    });
    const joined = await joinLobbyAndTryPair(b.id);
    expect(joined?.status).toBe("WAITING");
  });

  // Best-effort concurrency smoke test, same caveat as the retry double-book
  // regression above: a fast local Postgres may not actually overlap the two
  // calls, so this alone can't prove the fix — the unique index test above is
  // the real guarantee. This documents the scenario and verifies the loser of
  // the race degrades gracefully (returns the existing queue state instead of
  // erroring or creating a second entry).
  it("never leaves a player with two live entries after concurrent joins", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    const c = await createTestUser({ region: "USA East" });

    const results = await Promise.all([joinLobbyAndTryPair(a.id), joinLobbyAndTryPair(a.id)]);
    expect(results.every((r) => r !== null)).toBe(true);

    const aEntries = await prisma.ratingLobbyEntry.findMany({ where: { userId: a.id } });
    expect(aEntries.length).toBe(1);

    // Give the surviving entry a candidate; if the race had created two
    // entries, b and c would each have been pairable with one, leaving a in
    // two live matches.
    await joinLobbyAndTryPair(b.id);
    await joinLobbyAndTryPair(c.id);

    const aUnresolvedMatches = await prisma.ratingMatch.count({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }], status: "PENDING_REPORT" },
    });
    expect(aUnresolvedMatches).toBeLessThanOrEqual(1);
  });
});

describe("retryPairForWaitingUser", () => {
  it("pairs two already-waiting users who missed each other at their own join time", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });

    // Direct inserts bypass joinLobbyAndTryPair's own attemptPairing call —
    // simulates two joins that didn't overlap live (e.g. seconds apart with
    // no one polling in between), which previously only got caught by the
    // 5-minute sweepLobbyPairing cron.
    await prisma.ratingLobbyEntry.create({
      data: { userId: a.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });
    await prisma.ratingLobbyEntry.create({
      data: { userId: b.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });

    await retryPairForWaitingUser(a.id);

    const entryA = await getActiveLobbyEntry(a.id);
    const entryB = await getActiveLobbyEntry(b.id);
    expect(entryA?.status).toBe("PAIRED");
    expect(entryB?.status).toBe("PAIRED");
    expect(entryA?.match?.id).toBe(entryB?.match?.id);
  });

  it("is a no-op for a user who isn't waiting", async () => {
    const a = await createTestUser({ region: "USA East" });
    await expect(retryPairForWaitingUser(a.id)).resolves.toBeUndefined();
    const entries = await prisma.ratingLobbyEntry.count({ where: { userId: a.id } });
    expect(entries).toBe(0);
  });

  // Regression test for a real prod incident: a player ended up in two
  // simultaneous live matches (1.1s apart), caused by two concurrent
  // retryPairForWaitingUser calls for the same entry (e.g. two open tabs)
  // each finding a different still-WAITING candidate and both succeeding.
  //
  // Best-effort: a plain Promise.all of two real calls against a fast local
  // Postgres with no network latency isn't guaranteed to actually overlap —
  // one call's transaction can complete before the other starts, so this
  // won't reliably fail even without the fix. The real guarantee is
  // structural (see attemptPairing's comment: a single-row conditional
  // UPDATE can only ever be won by one concurrent transaction, by Postgres's
  // own row-locking — not something a timing-dependent test can prove
  // either way). Kept as a smoke test and as documentation of the scenario.
  it("never double-books the same waiting user across two concurrent retries", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    const c = await createTestUser({ region: "USA East" });

    await prisma.ratingLobbyEntry.create({
      data: { userId: a.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });
    await prisma.ratingLobbyEntry.create({
      data: { userId: b.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });
    await prisma.ratingLobbyEntry.create({
      data: { userId: c.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });

    await Promise.all([retryPairForWaitingUser(a.id), retryPairForWaitingUser(a.id)]);

    const aUnresolvedMatches = await prisma.ratingMatch.count({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }], status: "PENDING_REPORT" },
    });
    expect(aUnresolvedMatches).toBe(1);

    // Whichever of b/c didn't get matched must still be cleanly WAITING —
    // not stranded PAIRED with no match (the partial-claim leak a naive
    // "claim both ids in one updateMany" fix would produce).
    const bEntry = await prisma.ratingLobbyEntry.findFirst({ where: { userId: b.id } });
    const cEntry = await prisma.ratingLobbyEntry.findFirst({ where: { userId: c.id } });
    const statuses = [bEntry?.status, cEntry?.status].sort();
    expect(statuses).toEqual(["PAIRED", "WAITING"]);
  });

  it("never throws — this runs on every 5s lobby-page poll, so a failure here must not break the page", async () => {
    const a = await createTestUser({ region: "USA East" });
    await prisma.ratingLobbyEntry.create({
      data: { userId: a.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });

    const spy = vi.spyOn(prisma.user, "findUniqueOrThrow").mockRejectedValueOnce(new Error("simulated DB blip"));
    try {
      await expect(retryPairForWaitingUser(a.id)).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("does not pair across regions outside either side's match distance", async () => {
    const a = await createTestUser({ region: "USA East", maxMatchDistanceKm: 1 });
    const b = await createTestUser({ region: "East Asia", maxMatchDistanceKm: 1 });

    await prisma.ratingLobbyEntry.create({
      data: { userId: a.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });
    await prisma.ratingLobbyEntry.create({
      data: { userId: b.id, expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });

    await retryPairForWaitingUser(a.id);

    const entryA = await getActiveLobbyEntry(a.id);
    expect(entryA?.status).toBe("WAITING");
  });
});

describe("createDirectMatch", () => {
  it("creates a match discoverable via getActiveLobbyEntry for both players", async () => {
    const a = await createTestUser();
    const b = await createTestUser();

    const match = await prisma.$transaction((tx) => createDirectMatch(tx, a.id, b.id, PairingMethod.REMATCH));

    expect(match.player1Id).toBe(a.id);
    expect(match.player2Id).toBe(b.id);
    expect(match.pairingMethod).toBe(PairingMethod.REMATCH);
    expect(match.status).toBe("PENDING_REPORT");

    const entryA = await getActiveLobbyEntry(a.id);
    const entryB = await getActiveLobbyEntry(b.id);
    expect(entryA?.match?.id).toBe(match.id);
    expect(entryB?.match?.id).toBe(match.id);
  });

  it("defaults to non-practice for both sides when not specified", async () => {
    const a = await createTestUser();
    const b = await createTestUser();

    const match = await prisma.$transaction((tx) => createDirectMatch(tx, a.id, b.id, PairingMethod.REMATCH));

    expect(match.player1IsPracticing).toBe(false);
    expect(match.player2IsPracticing).toBe(false);
  });

  it("carries through each side's practicing flag when given", async () => {
    const a = await createTestUser();
    const b = await createTestUser();

    const match = await prisma.$transaction((tx) =>
      createDirectMatch(tx, a.id, b.id, PairingMethod.REMATCH, true, false),
    );

    expect(match.player1IsPracticing).toBe(true);
    expect(match.player2IsPracticing).toBe(false);
  });
});

describe("requestChallenge", () => {
  it("opens a request the host can answer, and creates no match on its own", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);

    const result = await requestChallenge(host.id, asker.id);

    expect(result).toEqual({ ok: true, requestId: expect.any(String) });
    // The whole point of the handshake: the click does not pair anybody.
    expect(await prisma.ratingMatch.count()).toBe(0);
    const request = await prisma.challengeRequest.findFirstOrThrow();
    expect(request.hostId).toBe(host.id);
    expect(request.requesterId).toBe(asker.id);
    expect(request.status).toBe(ChallengeRequestStatus.PENDING);
    // The host is still in the queue and can still be paired normally.
    expect(await getActiveLobbyEntry(host.id)).toMatchObject({ status: "WAITING" });
  });

  it("renews the asker's own request instead of stacking a second one", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);

    const first = await requestChallenge(host.id, asker.id);
    const second = await requestChallenge(host.id, asker.id);

    expect(first).toEqual(second);
    expect(await prisma.challengeRequest.count()).toBe(1);
  });

  it("refuses your own link", async () => {
    const host = await createTestUser();
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, host.id)).toEqual({ ok: false, reason: "SELF" });
  });

  it("refuses when the host is not in the queue", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "NOT_QUEUED" });
  });

  // The case the whole design turns on: a link pasted in a channel outlives
  // the sitting it was pasted during, and must do nothing afterwards.
  it("refuses once the host's entry has lapsed, even though the row is still WAITING", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    await prisma.ratingLobbyEntry.updateMany({
      where: { userId: host.id, status: LobbyEntryStatus.WAITING },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "NOT_QUEUED" });
  });

  it("refuses when the host is already in a match", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    const other = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    await prisma.$transaction((tx) => createDirectMatch(tx, host.id, other.id, PairingMethod.REMATCH));

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "TAKEN" });
  });

  it("refuses an asker who is already in a match", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    const other = await createTestUser();
    await prisma.$transaction((tx) => createDirectMatch(tx, asker.id, other.id, PairingMethod.REMATCH));
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "ALREADY_PLAYING" });
  });

  it("refuses a blocked pair, in either direction", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await blockUser(asker.id, host.id);
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "BLOCKED" });
  });

  it("refuses a banned asker", async () => {
    const host = await createTestUser();
    const asker = await createTestUser({ status: UserStatus.BANNED });
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "BANNED" });
  });

  it("hides a banned host behind the same answer as one who left", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    await prisma.user.update({ where: { id: host.id }, data: { status: UserStatus.BANNED } });

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "NOT_QUEUED" });
  });

  it("refuses an asker still serving a timeout cooldown", async () => {
    const host = await createTestUser();
    const asker = await createTestUser({ queueCooldownUntil: new Date(Date.now() + 5 * 60 * 1000) });
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "QUEUE_COOLDOWN" });
  });

  it("refuses an asker who has never set a region", async () => {
    const host = await createTestUser();
    const asker = await createTestUser({ region: null });
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "NO_REGION" });
  });

  it("refuses an asker queued in the other mode", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    await joinLobbyAndTryPair(asker.id, false, null, MatchMode.RANDITTO);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "MODE_MISMATCH" });
  });

  // The point of reusing canMatch: the link skips the wait for an opponent,
  // not the rules about who an acceptable one is. Without this, two friends
  // could arrange any set the queue would have refused.
  //
  // The band has to be declared for there to be one — maxRatingGap defaults
  // to null, meaning any rating, so a 1500 and a 2600 with nothing set is a
  // pairing the queue allows too, and the link matching it is the rule being
  // kept rather than broken.
  it("refuses a pairing the host's own rating band would have refused", async () => {
    const host = await createTestUser({ rating: 1500, gamesPlayed: 50, maxRatingGap: 300 });
    const asker = await createTestUser({ rating: 2600, gamesPlayed: 50 });
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "FILTERS" });
  });

  it("refuses a rematch inside the cooldown either side has set", async () => {
    const host = await createTestUser({ rematchCooldownHours: 24 });
    const asker = await createTestUser();
    await createPastMatch(host.id, asker.id, new Date(Date.now() - 60 * 60 * 1000));
    await joinLobbyAndTryPair(host.id);

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "FILTERS" });
  });

  it("refuses while the ladder is between seasons", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    await prisma.season.create({
      data: {
        name: "Season 1",
        startsAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
        scheduledEndAt: new Date(Date.now() - 1000),
      },
    });

    expect(await requestChallenge(host.id, asker.id)).toEqual({ ok: false, reason: "QUEUE_CLOSED" });
  });
});

describe("respondToChallengeRequest", () => {
  async function openRequest() {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    const request = await requestChallenge(host.id, asker.id);
    if (!request.ok) throw new Error(`fixture failed: ${request.reason}`);
    return { host, asker, requestId: request.requestId };
  }

  it("creates the match when the host accepts", async () => {
    const { host, asker, requestId } = await openRequest();

    const result = await respondToChallengeRequest(host.id, requestId, true);

    expect(result).toEqual({ ok: true, matchId: expect.any(String) });
    const hostEntry = await getActiveLobbyEntry(host.id);
    const askerEntry = await getActiveLobbyEntry(asker.id);
    expect(hostEntry?.match?.id).toBe(askerEntry?.match?.id);
    expect(hostEntry?.match?.player1Id).toBe(host.id);
    expect(hostEntry?.match?.player2Id).toBe(asker.id);
    expect(hostEntry?.match?.pairingMethod).toBe(PairingMethod.MANUAL);
    const request = await prisma.challengeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(request.status).toBe(ChallengeRequestStatus.ACCEPTED);
    expect(request.matchId).toBe(hostEntry?.match?.id);
  });

  it("consumes the host's waiting entry, so the queue can't pair them again", async () => {
    const { host, requestId } = await openRequest();

    await respondToChallengeRequest(host.id, requestId, true);

    expect(await prisma.ratingLobbyEntry.count({ where: { userId: host.id, status: LobbyEntryStatus.WAITING } })).toBe(
      0,
    );
  });

  it("records a decline and creates nothing", async () => {
    const { host, requestId } = await openRequest();

    expect(await respondToChallengeRequest(host.id, requestId, false)).toEqual({ ok: true, matchId: null });

    expect(await prisma.ratingMatch.count()).toBe(0);
    const request = await prisma.challengeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(request.status).toBe(ChallengeRequestStatus.DECLINED);
    expect(request.decidedAt).not.toBeNull();
    // Declining is not leaving the queue.
    expect(await getActiveLobbyEntry(host.id)).toMatchObject({ status: "WAITING" });
  });

  it("refuses an answer from anyone but the host", async () => {
    const { asker, requestId } = await openRequest();

    expect(await respondToChallengeRequest(asker.id, requestId, true)).toEqual({
      ok: false,
      reason: "REQUEST_GONE",
    });
  });

  it("answers a request only once", async () => {
    const { host, requestId } = await openRequest();

    expect((await respondToChallengeRequest(host.id, requestId, true)).ok).toBe(true);
    expect(await respondToChallengeRequest(host.id, requestId, true)).toEqual({
      ok: false,
      reason: "REQUEST_GONE",
    });
    expect(await prisma.ratingMatch.count()).toBe(1);
  });

  // The asker's presence, expressed the same way the host's is. A request
  // nobody is renewing any more is one its author has walked away from.
  it("refuses an expired request and retires it", async () => {
    const { host, requestId } = await openRequest();
    await prisma.challengeRequest.update({
      where: { id: requestId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    expect(await respondToChallengeRequest(host.id, requestId, true)).toEqual({
      ok: false,
      reason: "REQUEST_GONE",
    });
    const request = await prisma.challengeRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(request.status).toBe(ChallengeRequestStatus.EXPIRED);
    expect(await prisma.ratingMatch.count()).toBe(0);
  });

  // The host's yes is a yes to the match as it stands when they give it, not
  // as it stood when the request arrived.
  it("re-checks the rules at the answer, not only at the ask", async () => {
    const { host, asker, requestId } = await openRequest();
    await blockUser(asker.id, host.id);

    expect(await respondToChallengeRequest(host.id, requestId, true)).toEqual({ ok: false, reason: "BLOCKED" });
    expect(await prisma.ratingMatch.count()).toBe(0);
  });

  it("reports a host the queue paired in the meantime as taken", async () => {
    const { host, requestId } = await openRequest();
    const other = await createTestUser();
    await prisma.$transaction((tx) => createDirectMatch(tx, host.id, other.id, PairingMethod.REMATCH));

    expect(await respondToChallengeRequest(host.id, requestId, true)).toEqual({ ok: false, reason: "TAKEN" });
  });

  it("retires the host's other asks once one is accepted", async () => {
    const host = await createTestUser();
    const first = await createTestUser();
    const second = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    const accepted = await requestChallenge(host.id, first.id);
    const other = await requestChallenge(host.id, second.id);
    if (!accepted.ok || !other.ok) throw new Error("fixture failed");

    await respondToChallengeRequest(host.id, accepted.requestId, true);

    const leftover = await prisma.challengeRequest.findUniqueOrThrow({ where: { id: other.requestId } });
    expect(leftover.status).toBe(ChallengeRequestStatus.EXPIRED);
  });
});

describe("touchChallengeRequest", () => {
  it("pushes an unanswered request's deadline forward", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    const request = await requestChallenge(host.id, asker.id);
    if (!request.ok) throw new Error("fixture failed");
    const before = new Date(Date.now() - 30 * 1000);
    await prisma.challengeRequest.update({ where: { id: request.requestId }, data: { expiresAt: before } });

    await touchChallengeRequest(asker.id, request.requestId);

    const renewed = await prisma.challengeRequest.findUniqueOrThrow({ where: { id: request.requestId } });
    expect(renewed.expiresAt.getTime()).toBeGreaterThan(before.getTime());
  });

  it("does nothing for anyone but the asker", async () => {
    const host = await createTestUser();
    const asker = await createTestUser();
    const stranger = await createTestUser();
    await joinLobbyAndTryPair(host.id);
    const request = await requestChallenge(host.id, asker.id);
    if (!request.ok) throw new Error("fixture failed");
    const pinned = new Date(Date.now() - 30 * 1000);
    await prisma.challengeRequest.update({ where: { id: request.requestId }, data: { expiresAt: pinned } });

    await touchChallengeRequest(stranger.id, request.requestId);

    const unchanged = await prisma.challengeRequest.findUniqueOrThrow({ where: { id: request.requestId } });
    expect(unchanged.expiresAt.getTime()).toBe(pinned.getTime());
  });
});

describe("setMatchRoomCode", () => {
  it("lets the assigned host set the room code", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const match = await prisma.$transaction((tx) => createDirectMatch(tx, a.id, b.id, PairingMethod.REMATCH));
    const hostId = getRoomHostId(match);

    await setMatchRoomCode(hostId, match.id, "AB123");

    const updated = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    expect(updated.roomCode).toBe("AB123");
    expect(updated.roomCodeSetById).toBe(hostId);
  });

  it("rejects the non-host trying to set the room code", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const match = await prisma.$transaction((tx) => createDirectMatch(tx, a.id, b.id, PairingMethod.REMATCH));
    const hostId = getRoomHostId(match);
    const nonHostId = hostId === a.id ? b.id : a.id;

    await expect(setMatchRoomCode(nonHostId, match.id, "AB123")).rejects.toThrow(/assigned host/i);
  });
});

describe("updateLobbyRoomCode", () => {
  it("sets the room code on the waiting entry", async () => {
    const a = await createTestUser();
    await createWaitingEntry(a.id, null);

    await updateLobbyRoomCode(a.id, "AB123");

    const entry = await prisma.ratingLobbyEntry.findFirstOrThrow({ where: { userId: a.id } });
    expect(entry.existingRoomCode).toBe("AB123");
  });

  it("clears a previously set room code when given empty", async () => {
    const a = await createTestUser();
    await createWaitingEntry(a.id, "AB123");

    await updateLobbyRoomCode(a.id, null);

    const entry = await prisma.ratingLobbyEntry.findFirstOrThrow({ where: { userId: a.id } });
    expect(entry.existingRoomCode).toBeNull();
  });

  it("rejects a malformed room code", async () => {
    const a = await createTestUser();
    await createWaitingEntry(a.id, null);

    await expect(updateLobbyRoomCode(a.id, "AB12")).rejects.toThrow(/5 characters/i);

    const entry = await prisma.ratingLobbyEntry.findFirstOrThrow({ where: { userId: a.id } });
    expect(entry.existingRoomCode).toBeNull();
  });

  it("throws for a user who isn't in the queue", async () => {
    const a = await createTestUser();

    await expect(updateLobbyRoomCode(a.id, "AB123")).rejects.toThrow(/not in the queue/i);
  });
});

describe("getActiveLobbyEntry resolves stale in-session matches", () => {
  it("returns a match as CONFIRMED once a character-pick timeout has forfeited it", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const match = await prisma.$transaction((tx) => createDirectMatch(tx, a.id, b.id, PairingMethod.REMATCH));

    await startFirstGame(a.id, match.id);
    const game = await getCurrentGame(match.id);
    if (!game) throw new Error("expected game 1");
    await pickGameCharacter(game.actorAId, match.id, 1, "Mario"); // a side locks in; the other never does
    await prisma.matchGame.update({
      where: { id: game.id },
      data: { characterPickDeadline: new Date(Date.now() - CHARACTER_TIMEOUT_MS - 1000) },
    });

    // The lobby entry itself must surface the forfeit — before the lazy
    // resolvers ran here, it returned the stale in-progress match, so
    // PairedView skipped its ended-state check and offered "start the next
    // game" on a set that had already been decided (the game-5 timeout
    // showed "Start Game 6 stage striking" to the winner).
    const entry = await getActiveLobbyEntry(a.id);
    expect(entry?.match?.status).toBe("CONFIRMED");
    expect(entry?.match?.reportedWinnerId).toBe(game.actorAId);
  });
});

describe("queue entry expiry", () => {
  function createExpiredEntry(userId: string) {
    return prisma.ratingLobbyEntry.create({
      data: { userId, status: LobbyEntryStatus.WAITING, expiresAt: new Date(Date.now() - 60_000) },
    });
  }

  it("stops reporting an expired WAITING entry as an active queue spot", async () => {
    const a = await createTestUser();
    await createExpiredEntry(a.id);

    // Every pairing path (attemptPairing, retryPairForWaitingUser,
    // sweepLobbyPairing) already requires expiresAt > now, so reporting this as
    // WAITING only ever showed the player a search that could never succeed.
    await expect(getActiveLobbyEntry(a.id)).resolves.toBeNull();
  });

  it("retires an expired entry so the player can queue again", async () => {
    const a = await createTestUser({ region: "USA East" });
    const stale = await createExpiredEntry(a.id);

    const entry = await joinLobbyAndTryPair(a.id);

    // Not just a no-op through getActiveLobbyEntry: the stale row still holds
    // the unique partial index on (userId) WHERE status = 'WAITING', so a
    // requeue only succeeds if it actually gets retired.
    expect(entry?.status).toBe(LobbyEntryStatus.WAITING);
    expect(entry?.id).not.toBe(stale.id);
    await expect(prisma.ratingLobbyEntry.findUniqueOrThrow({ where: { id: stale.id } })).resolves.toMatchObject({
      status: LobbyEntryStatus.EXPIRED,
    });
    expect((await getActiveLobbyEntry(a.id))?.id).toBe(entry?.id);
  });
});

describe("touchWaitingLobbyEntry (queue presence heartbeat)", () => {
  function createWaitingEntry(userId: string, expiresAt: Date) {
    return prisma.ratingLobbyEntry.create({
      data: { userId, status: LobbyEntryStatus.WAITING, expiresAt },
    });
  }

  it("extends a waiting entry that is close to lapsing", async () => {
    const a = await createTestUser();
    const entry = await createWaitingEntry(a.id, new Date(Date.now() + 60_000));

    await touchWaitingLobbyEntry(a.id);

    const updated = await prisma.ratingLobbyEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(updated.status).toBe(LobbyEntryStatus.WAITING);
    // Pushed a full window ahead, not just topped up by the minute it had left.
    expect(updated.expiresAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60 * 1000);
  });

  it("leaves a still-fresh entry untouched, so a 5s poll isn't a write every tick", async () => {
    const a = await createTestUser();
    const original = new Date(Date.now() + 9 * 60 * 1000);
    const entry = await createWaitingEntry(a.id, original);

    await touchWaitingLobbyEntry(a.id);

    const updated = await prisma.ratingLobbyEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(updated.expiresAt.getTime()).toBe(original.getTime());
  });

  it("does not revive an entry that already lapsed, so the player requeues", async () => {
    const a = await createTestUser();
    const lapsed = new Date(Date.now() - 60_000);
    const entry = await createWaitingEntry(a.id, lapsed);

    await touchWaitingLobbyEntry(a.id);

    const updated = await prisma.ratingLobbyEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(updated.expiresAt.getTime()).toBe(lapsed.getTime());
    await expect(getActiveLobbyEntry(a.id)).resolves.toBeNull();
  });

  it("keeps a player matchable past their original deadline when they keep polling", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });

    // b is one minute from lapsing — a stand-in for a player who joined ~9
    // minutes ago, whose earlier ~5s polls would long since have renewed them.
    await createWaitingEntry(b.id, new Date(Date.now() + 60_000));
    await touchWaitingLobbyEntry(b.id);

    await createWaitingEntry(a.id, new Date(Date.now() + 10 * 60 * 1000));
    await retryPairForWaitingUser(a.id);

    const entryB = await getActiveLobbyEntry(b.id);
    expect(entryB?.status).toBe(LobbyEntryStatus.PAIRED);
  });

  it("is a no-op for a player who isn't waiting", async () => {
    const a = await createTestUser();
    await expect(touchWaitingLobbyEntry(a.id)).resolves.toBeUndefined();
    expect(await prisma.ratingLobbyEntry.count({ where: { userId: a.id } })).toBe(0);
  });
});

describe("pairing notifications", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("still returns the pairing when the match-found push throws", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    await createWaitingEntry(a.id);

    // push-server documents this as never throwing, but its body makes
    // unguarded prisma calls. A transient failure there must not fail the join
    // *after* the match exists — the caller's page would keep the pre-join tree
    // (no poller mounted) and the player wouldn't see their match until a
    // manual reload.
    vi.spyOn(pushServer, "notifyMatchFoundToUsers").mockImplementation(() => {
      throw new Error("push exploded");
    });

    const entry = await joinLobbyAndTryPair(b.id);

    expect(entry?.status).toBe(LobbyEntryStatus.PAIRED);
    // The match itself really was created — the failing notification didn't roll
    // the pairing back or fail the call.
    await expect(prisma.ratingMatch.count({ where: { OR: [{ player1Id: b.id }, { player2Id: b.id }] } })).resolves.toBe(
      1,
    );
  });

  it("DMs both players when a pair is made", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    await createWaitingEntry(a.id);

    // Cleared immediately before the action, not just set up in beforeEach:
    // these DMs are sent from a deferred, fire-and-forget callback, so one
    // belonging to an earlier test can still be in flight when this one
    // starts and land on the same spy.
    vi.mocked(discordBot.sendDiscordDM).mockClear();

    await joinLobbyAndTryPair(b.id);

    // The DM runs inside the deferred, fire-and-forget notification callback,
    // so poll until it lands rather than asserting on the very next tick.
    //
    // Both players are DMed, rather than *only* these two: an earlier test's
    // in-flight callback can land after the clear above as easily as before
    // it, so an assertion on the whole call list fails on a DM this test
    // never caused — about one run in three once enough pairing tests sit
    // ahead of it, and the clear alone never did close that window. What this
    // test is actually about is that a pairing DMs both sides, which an extra
    // call from somewhere else does not make untrue.
    await vi.waitFor(() => {
      const ids = vi.mocked(discordBot.sendDiscordDM).mock.calls.map(([discordId]) => discordId);
      expect(ids).toContain(a.discordId);
      expect(ids).toContain(b.discordId);
    });
  });
});

describe("notifyMatchFoundViaDiscord", () => {
  it("DMs both players a link to the Lobby", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const dm = vi.mocked(discordBot.sendDiscordDM);
    dm.mockClear(); // see the note on the pairing test above

    await notifyMatchFoundViaDiscord(a.id, b.id);

    expect(dm.mock.calls.map(([discordId]) => discordId).sort()).toEqual([a.discordId, b.discordId].sort());
    expect(dm.mock.calls[0][1]).toContain("/lobby");
  });

  it("uses Spanish copy for a player whose preferredLanguage is es", async () => {
    const spanish = await createTestUser({ preferredLanguage: "es" });
    const english = await createTestUser({ preferredLanguage: "en" });
    const dm = vi.mocked(discordBot.sendDiscordDM);

    await notifyMatchFoundViaDiscord(spanish.id, english.id);

    expect(dm.mock.calls.find(([discordId]) => discordId === spanish.discordId)?.[1]).toContain("Partida encontrada");
    expect(dm.mock.calls.find(([discordId]) => discordId === english.discordId)?.[1]).toContain("Match found");
  });
});

function createWaitingEntry(
  userId: string,
  existingRoomCode: string | null = null,
  joinedAt: Date = new Date(),
  isPracticing = false,
) {
  return prisma.ratingLobbyEntry.create({
    data: {
      userId,
      status: LobbyEntryStatus.WAITING,
      existingRoomCode,
      isPracticing,
      joinedAt,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
  });
}

describe("sweepLobbyPairing", () => {
  it("makes one waiting entry host when only they have an existing room code", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    await createWaitingEntry(a.id, "AB123");
    await createWaitingEntry(b.id, null);

    const paired = await sweepLobbyPairing();

    expect(paired).toBe(1);
    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match.roomCode).toBe("AB123");
    expect(match.roomCodeSetById).toBe(a.id);
  });

  it("uses the last joiner's code when both waiting entries have one", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    const now = Date.now();
    // Explicit, distinct joinedAt values — two awaited creates can land in
    // the same millisecond on fast hardware, which would otherwise hit the
    // "equal joinedAt falls to a" tie-break in resolvePrefilledRoom and mask
    // what this test is actually asserting.
    await createWaitingEntry(a.id, "AB123", new Date(now));
    await createWaitingEntry(b.id, "CD456", new Date(now + 1));

    const paired = await sweepLobbyPairing();

    expect(paired).toBe(1);
    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match.roomCode).toBe("CD456");
    expect(match.roomCodeSetById).toBe(b.id);
  });

  it("leaves the room code unset when neither waiting entry has an existing one", async () => {
    const a = await createTestUser({ region: "USA East" });
    const b = await createTestUser({ region: "USA East" });
    await createWaitingEntry(a.id, null);
    await createWaitingEntry(b.id, null);

    await sweepLobbyPairing();

    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] },
    });
    expect(match.roomCode).toBeNull();
    expect(match.roomCodeSetById).toBeNull();
  });

  // The sweep is a second implementation of the same compatibility rules, so
  // the practice-track rating has to be judged here too — a pair blocked at
  // join time must not slip through once the cron looks at it.
  it("measures a practising waiter on their practice rating, not their ladder rating", async () => {
    const now = Date.now();
    const practicing = await createTestUser({
      region: "USA East",
      rating: 1900,
      gamesPlayed: 50,
      practiceRating: 1500,
      practiceGamesPlayed: 50,
    });
    const ladder = await createTestUser({ region: "USA East", rating: 2000, gamesPlayed: 50, maxRatingGap: 200 });
    await createWaitingEntry(practicing.id, null, new Date(now), true);
    await createWaitingEntry(ladder.id, null, new Date(now + 1));

    expect(await sweepLobbyPairing()).toBe(0);
    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: practicing.id }, { player2Id: practicing.id }] },
    });
    expect(match).toBeNull();
  });

  it("pairs a practising waiter whose practice rating is inside the opponent's gap", async () => {
    const now = Date.now();
    const practicing = await createTestUser({
      region: "USA East",
      rating: 1200,
      gamesPlayed: 50,
      practiceRating: 1900,
      practiceGamesPlayed: 50,
    });
    const ladder = await createTestUser({ region: "USA East", rating: 2000, gamesPlayed: 50, maxRatingGap: 200 });
    await createWaitingEntry(practicing.id, null, new Date(now), true);
    await createWaitingEntry(ladder.id, null, new Date(now + 1));

    expect(await sweepLobbyPairing()).toBe(1);
    const match = await prisma.ratingMatch.findFirstOrThrow({
      where: { OR: [{ player1Id: practicing.id }, { player2Id: practicing.id }] },
    });
    const practicingIsPlayer1 = match.player1Id === practicing.id;
    expect(practicingIsPlayer1 ? match.player1IsPracticing : match.player2IsPracticing).toBe(true);
  });
});

describe("filters loosen the longer a player waits", () => {
  // The first step of either schedule lands inside three minutes; these
  // back-date joinedAt rather than waiting for it. The whole point is the
  // pairing paths reading each side's own wait, so the clock is the fixture
  // here — as is widenFiltersWhileWaiting, which is off by default and has to
  // be asked for.
  const PAST_FIRST_STEP = 3 * 60 * 1000;

  it("pairs two players whose own rating bands were too tight at join time", async () => {
    // 180 points apart with both bands at 100: nobody pairs at join time, and
    // on a queue this thin nobody ever would.
    const a = await createTestUser({
      region: "USA East",
      rating: 1500,
      gamesPlayed: 50,
      maxRatingGap: 100,
      widenFiltersWhileWaiting: true,
    });
    const b = await createTestUser({
      region: "USA East",
      rating: 1680,
      gamesPlayed: 50,
      maxRatingGap: 100,
      widenFiltersWhileWaiting: true,
    });

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);
    expect(
      await prisma.ratingMatch.findFirst({ where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] } }),
    ).toBeNull();

    // Two steps in (5 minutes), both bands have reached 200, which covers 180.
    const waited = new Date(Date.now() - 6 * 60 * 1000);
    await prisma.ratingLobbyEntry.updateMany({
      where: { userId: { in: [a.id, b.id] }, status: LobbyEntryStatus.WAITING },
      data: { joinedAt: waited },
    });

    expect(await sweepLobbyPairing()).toBe(1);
    expect(
      await prisma.ratingMatch.findFirst({ where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] } }),
    ).not.toBeNull();
  });

  it("leaves the pair apart when either side opted out", async () => {
    const a = await createTestUser({
      region: "USA East",
      rating: 1500,
      gamesPlayed: 50,
      maxRatingGap: 100,
      widenFiltersWhileWaiting: true,
    });
    const b = await createTestUser({
      region: "USA East",
      rating: 1680,
      gamesPlayed: 50,
      maxRatingGap: 100,
      widenFiltersWhileWaiting: false,
    });
    await createWaitingEntry(a.id, null, new Date(Date.now() - PAST_FIRST_STEP));
    await createWaitingEntry(b.id, null, new Date(Date.now() - PAST_FIRST_STEP));

    // a's band widened, b's did not — and a match needs both sides to allow
    // it, so the tighter one still decides.
    expect(await sweepLobbyPairing()).toBe(0);
    expect(
      await prisma.ratingMatch.findFirst({ where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] } }),
    ).toBeNull();
  });

  it("reaches a region outside the radius both players set", async () => {
    // USA East to USA Central is ~957 km, outside the ~400 mi (640 km) radius
    // both of them chose, inside the ~800 mi (1,300 km) one step widens to.
    const a = await createTestUser({
      region: "USA East",
      gamesPlayed: 50,
      maxMatchDistanceKm: 640,
      widenFiltersWhileWaiting: true,
    });
    const b = await createTestUser({
      region: "USA Central",
      gamesPlayed: 50,
      maxMatchDistanceKm: 640,
      widenFiltersWhileWaiting: true,
    });

    await joinLobbyAndTryPair(a.id);
    await joinLobbyAndTryPair(b.id);
    expect(
      await prisma.ratingMatch.findFirst({ where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] } }),
    ).toBeNull();

    const waited = new Date(Date.now() - PAST_FIRST_STEP);
    await prisma.ratingLobbyEntry.updateMany({
      where: { userId: { in: [a.id, b.id] }, status: LobbyEntryStatus.WAITING },
      data: { joinedAt: waited },
    });

    // The poll path, not the sweep: this is the one that runs on every lobby
    // render, so it is where a waiting player's widened radius has to be read.
    await retryPairForWaitingUser(a.id);
    expect(
      await prisma.ratingMatch.findFirst({ where: { OR: [{ player1Id: a.id }, { player2Id: a.id }] } }),
    ).not.toBeNull();
  });

  it("keeps a radius a radius — a long wait never reaches worldwide", async () => {
    // Hawaii to Ontario is far past every finite preset, so the widest option
    // a player could have picked still doesn't cover it. Only "Any distance",
    // which widening deliberately never reaches, would.
    const a = await createTestUser({
      region: "Hawaii",
      gamesPlayed: 50,
      maxMatchDistanceKm: 2400,
      widenFiltersWhileWaiting: true,
    });
    const b = await createTestUser({
      region: "Ontario",
      gamesPlayed: 50,
      maxMatchDistanceKm: 2400,
      widenFiltersWhileWaiting: true,
    });
    await createWaitingEntry(a.id, null, new Date(Date.now() - 60 * 60 * 1000));
    await createWaitingEntry(b.id, null, new Date(Date.now() - 60 * 60 * 1000));

    expect(await sweepLobbyPairing()).toBe(0);
  });
});

describe("banned accounts are excluded from matchmaking", () => {
  // Regression: banning only blocked *joining* the queue. Someone already
  // waiting stayed a live candidate, so mods banned a player and watched
  // them keep getting matched — the ban looked like it hadn't worked.
  it("does not pair a waiting player who is banned after queueing", async () => {
    const banned = await createTestUser({ region: "USA East" });
    const other = await createTestUser({ region: "USA East" });

    const first = await joinLobbyAndTryPair(banned.id);
    expect(first?.status).toBe("WAITING");

    await prisma.user.update({ where: { id: banned.id }, data: { status: UserStatus.BANNED } });

    const second = await joinLobbyAndTryPair(other.id);
    expect(second?.status).toBe("WAITING");
    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: banned.id }, { player2Id: banned.id }] },
    });
    expect(match).toBeNull();
  });

  it("does not pair a banned waiting player during the sweep either", async () => {
    const banned = await createTestUser({ region: "USA East" });
    const other = await createTestUser({ region: "USA East" });

    await joinLobbyAndTryPair(banned.id);
    await prisma.user.update({ where: { id: banned.id }, data: { status: UserStatus.BANNED } });
    // Queue the other side directly so the join-time attempt doesn't run.
    await prisma.ratingLobbyEntry.create({
      data: {
        userId: other.id,
        status: LobbyEntryStatus.WAITING,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    await sweepLobbyPairing();

    const match = await prisma.ratingMatch.findFirst({
      where: { OR: [{ player1Id: banned.id }, { player2Id: banned.id }] },
    });
    expect(match).toBeNull();
  });
});
