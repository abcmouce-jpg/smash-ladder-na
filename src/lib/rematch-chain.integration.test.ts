import { describe, it, expect } from "vitest";
import { prisma } from "@/lib/db";
import { applyEloAndConfirm } from "@/lib/matches";
import { ConfirmationMethod, MatchStatus, PairingMethod, RatingAlgorithm } from "@/generated/prisma/enums";
import { createTestUser } from "@/test/factories";

// Seasons are picked by latest startsAt, so keep each run's distinct even when
// several runs happen inside one test (beforeEach clears them between tests).
let seasonOffset = 0;

// Plays a run of sets between two fresh, equally rated players inside one open
// season, all within the 24h chain window. Pairing methods mirror real play (a
// MANUAL first set, REMATCH after) but no longer gate the chain — the run is
// recognised from recent opponent history. Returns player 1's net change and
// each set's own delta, in the order they were played.
async function playRun(algorithm: RatingAlgorithm, results: readonly (0 | 1)[]) {
  await prisma.season.create({
    data: { name: `Rematch ${algorithm}`, algorithm, startsAt: new Date(Date.now() + seasonOffset++) },
  });
  const p1 = await createTestUser({ rating: 1500, gamesPlayed: 40 });
  const p2 = await createTestUser({ rating: 1500, gamesPlayed: 40 });

  const deltas: number[] = [];
  for (const [index, result] of results.entries()) {
    const winnerId = result === 1 ? p1.id : p2.id;
    const match = await prisma.ratingMatch.create({
      data: {
        player1Id: p1.id,
        player2Id: p2.id,
        status: MatchStatus.PENDING_REPORT,
        expiresAt: new Date(),
        pairingMethod: index === 0 ? PairingMethod.MANUAL : PairingMethod.REMATCH,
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
    const confirmed = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: match.id } });
    deltas.push(confirmed.player1RatingAfter! - confirmed.player1RatingBefore!);
  }

  const finalP1 = await prisma.user.findUniqueOrThrow({ where: { id: p1.id } });
  return { net: finalP1.rating - 1500, deltas };
}

describe("rematch chain pays from the live rating", () => {
  // Live pricing makes a run's total order-dependent on purpose: a loss is more
  // expensive the later it lands (the player is higher-rated by then), and each
  // repeated win is priced off the current state rather than the chain's
  // baseline. This replaces the old frozen-baseline model, which netted a 4-1
  // run the same amount in any order.

  it("charges more for a loss the later it lands in a winning streak (Elo)", async () => {
    const lossLast = await playRun(RatingAlgorithm.ELO, [1, 1, 1, 1, 0]);
    const lossMiddle = await playRun(RatingAlgorithm.ELO, [1, 1, 0, 1, 1]);
    const lossFirst = await playRun(RatingAlgorithm.ELO, [0, 1, 1, 1, 1]);

    // The same loss, moved earlier (to a lower rating), costs less: net climbs
    // as the loss moves from last to first.
    expect(lossLast.net).toBeLessThan(lossMiddle.net);
    expect(lossMiddle.net).toBeLessThan(lossFirst.net);
  });

  it("holds the same live-pricing ordering for Glicko-2", async () => {
    const lossLast = await playRun(RatingAlgorithm.GLICKO2, [1, 1, 1, 1, 0]);
    const lossFirst = await playRun(RatingAlgorithm.GLICKO2, [0, 1, 1, 1, 1]);

    expect(lossLast.net).toBeLessThan(lossFirst.net);
  });

  it("pays each repeated win less than the one before, and less than four ordinary wins", async () => {
    const { net, deltas } = await playRun(RatingAlgorithm.ELO, [1, 1, 1, 1]);

    expect(deltas).toHaveLength(4);
    for (let index = 1; index < deltas.length; index++) {
      expect(deltas[index]).toBeLessThan(deltas[index - 1]);
    }
    expect(net).toBe(deltas.reduce((sum, delta) => sum + delta, 0));
    // Four *unweighted* wins at 1500/1500 and K=24 would net 48.
    expect(net).toBeLessThan(4 * 12);
  });
});
