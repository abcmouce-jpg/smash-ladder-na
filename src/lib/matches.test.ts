import { describe, it, expect } from "vitest";
import { RatingAlgorithm } from "@/generated/prisma/enums";
import {
  eloDelta,
  expectedScore,
  getRoomHostId,
  kFactor,
  MAX_RATING_DELTA,
  nextRatingStates,
  smashmateDelta,
  SMASHMATE_K_FACTOR,
  type RatingState,
} from "@/lib/matches";
import { REMATCH_COMPOUNDING_FACTOR } from "@/lib/rematch-chain";

describe("Elo helpers", () => {
  describe("kFactor", () => {
    it("returns 40 for players under 10 games", () => {
      expect(kFactor(0)).toBe(40);
      expect(kFactor(9)).toBe(40);
    });

    it("returns 32 for players with 10-29 games", () => {
      expect(kFactor(10)).toBe(32);
      expect(kFactor(29)).toBe(32);
    });

    it("returns 24 for experienced players (30+)", () => {
      expect(kFactor(30)).toBe(24);
      expect(kFactor(100)).toBe(24);
    });
  });

  describe("expectedScore", () => {
    it("returns 0.5 for equal ratings", () => {
      expect(expectedScore(1500, 1500)).toBeCloseTo(0.5);
    });

    it("returns > 0.5 when self is higher rated", () => {
      expect(expectedScore(1600, 1500)).toBeGreaterThan(0.5);
    });

    it("returns < 0.5 when self is lower rated", () => {
      expect(expectedScore(1400, 1500)).toBeLessThan(0.5);
    });

    it("exactly 400 points higher gives ~0.91", () => {
      expect(expectedScore(1900, 1500)).toBeCloseTo(0.909, 2);
    });

    it("is symmetric: E(a,b) + E(b,a) = 1", () => {
      const e1 = expectedScore(1600, 1450);
      const e2 = expectedScore(1450, 1600);
      expect(e1 + e2).toBeCloseTo(1);
    });
  });

  describe("eloDelta", () => {
    it("winner gains and loser loses symmetrically for equal-games players", () => {
      const e1 = expectedScore(1500, 1500);
      const delta1 = eloDelta(30, 1, e1);
      const delta2 = eloDelta(30, 0, 1 - e1);
      expect(Math.round(1500 + delta1)).toBe(1512);
      expect(Math.round(1500 + delta2)).toBe(1488);
    });

    it("provisional player swings more than an experienced one, below the cap", () => {
      const e = expectedScore(1500, 1500);
      const provisionalGain = eloDelta(0, 1, e);
      const experiencedGain = eloDelta(30, 1, e);
      expect(provisionalGain).toBeGreaterThan(experiencedGain);
    });

    it("upset win yields a bigger gain than a favored win, below the cap", () => {
      const upsetGain = eloDelta(30, 1, expectedScore(1300, 1700));
      const favoredGain = eloDelta(30, 1, expectedScore(1700, 1300));
      expect(upsetGain).toBeGreaterThan(favoredGain);
    });

    // The whole point: no rating gap, and no provisional kFactor, should
    // ever be able to move a rating by more than MAX_RATING_DELTA in one set.
    it("caps a massive upset at MAX_RATING_DELTA regardless of the rating gap", () => {
      const hugeUpsetExpected = expectedScore(1000, 2500); // huge underdog
      expect(eloDelta(0, 1, hugeUpsetExpected)).toBe(MAX_RATING_DELTA);
    });

    it("caps a massive upset loss at -MAX_RATING_DELTA regardless of the rating gap", () => {
      const heavyFavoriteExpected = expectedScore(2500, 1000); // huge favorite
      expect(eloDelta(0, 0, heavyFavoriteExpected)).toBe(-MAX_RATING_DELTA);
    });

    it("stays uncapped for a modest gap where the raw swing is already under the cap", () => {
      const e = expectedScore(1500, 1550);
      const raw = kFactor(30) * (1 - e);
      expect(raw).toBeLessThan(MAX_RATING_DELTA);
      expect(eloDelta(30, 1, e)).toBeCloseTo(raw);
    });

    it("floors a heavily-favored win at +1 instead of letting it round down to +0", () => {
      const e = expectedScore(2200, 1200); // huge favorite, raw swing rounds to ~0
      const raw = kFactor(30) * (1 - e);
      expect(raw).toBeLessThan(0.5);
      expect(eloDelta(30, 1, e)).toBe(1);
    });

    // Used to be left as computed, which is what put a change of 0 on the
    // losing side of a lopsided set (see MIN_RATING_DELTA).
    it("floors an all-but-certain loss at -1", () => {
      const underdogExpected = expectedScore(1200, 2200); // near-zero chance of winning
      const raw = kFactor(30) * (0 - underdogExpected);
      expect(Math.abs(raw)).toBeLessThan(0.5);
      expect(eloDelta(30, 0, underdogExpected)).toBe(-1);
    });

    it("leaves an ordinary loss exactly as computed", () => {
      const e = expectedScore(1500, 1500);
      expect(eloDelta(30, 0, e)).toBeCloseTo(kFactor(30) * (0 - e), 10);
    });
  });
});

// The numbers a Smashmate player already knows, pinned against the curve a
// flat K of 32 produces: 16 on a win between equal ratings, and one point
// less (or one more, on the upset) for every 25 points of rating gap. These
// came from Smashmate's own rating simulation write-up, and they are the
// reason this is a separate algorithm rather than a kFactor tweak.
describe("smashmateDelta", () => {
  // [gap, what the higher-rated player gains by winning, what the lower-rated
  // player gains by winning]
  const TABLE: readonly [number, number, number][] = [
    [0, 16, 16],
    [25, 15, 17],
    [50, 14, 18],
    [75, 13, 19],
    [100, 12, 20],
  ];

  for (const [gap, favored, upset] of TABLE) {
    it(`moves ${favored}/${upset} at a ${gap}-point gap`, () => {
      const high = 1500 + gap;
      const low = 1500;
      expect(Math.round(smashmateDelta(1, expectedScore(high, low)))).toBe(favored);
      expect(Math.round(smashmateDelta(1, expectedScore(low, high)))).toBe(upset);
      // A loss is the mirror of the opponent's win, so the set is zero-sum
      // before rounding.
      expect(smashmateDelta(1, expectedScore(high, low)) + smashmateDelta(0, expectedScore(low, high))).toBeCloseTo(0);
    });
  }

  it("swings the same amount on a player's first set as on their four-hundredth", () => {
    const e = expectedScore(1500, 1600);
    // eloDelta tapers 40 -> 32 -> 24 over a player's first 30 sets; this does
    // not depend on games played at all, which is the whole difference.
    expect(eloDelta(0, 1, e)).not.toBeCloseTo(eloDelta(100, 1, e));
    expect(smashmateDelta(1, e)).toBeCloseTo(SMASHMATE_K_FACTOR * (1 - e));
  });

  it("caps a single set at MAX_RATING_DELTA, as Smashmate did at 30", () => {
    expect(MAX_RATING_DELTA).toBe(30);
    expect(smashmateDelta(1, expectedScore(1000, 2500))).toBe(MAX_RATING_DELTA);
    expect(smashmateDelta(0, expectedScore(2500, 1000))).toBe(-MAX_RATING_DELTA);
  });

  it("never reports a win as +0", () => {
    // K=32 against a 1,500-point-lower opponent is worth well under half a
    // point, which would round to +0 on the victory screen.
    const e = expectedScore(2500, 1000);
    expect(SMASHMATE_K_FACTOR * (1 - e)).toBeLessThan(1);
    expect(smashmateDelta(1, e)).toBe(1);
  });
});

describe("getRoomHostId", () => {
  it("always returns one of the two players", () => {
    const host = getRoomHostId({ id: "match1", player1Id: "player1", player2Id: "player2", roomCodeSetById: null });
    expect(["player1", "player2"]).toContain(host);
  });

  it("is stable across repeated calls for the same match", () => {
    const match = { id: "clabc123", player1Id: "p1", player2Id: "p2", roomCodeSetById: null };
    expect(getRoomHostId(match)).toBe(getRoomHostId(match));
  });

  it("picks different hosts for at least one pair across many match ids", () => {
    const hosts = new Set<string>();
    for (let i = 0; i < 50; i++) {
      hosts.add(getRoomHostId({ id: `match-${i}`, player1Id: "p1", player2Id: "p2", roomCodeSetById: null }));
    }
    expect(hosts.size).toBe(2);
  });

  it("returns roomCodeSetById directly when already set, regardless of the hash", () => {
    // match1/player1/player2 hashes to "player1" per the first test above —
    // an explicit roomCodeSetById of "player2" must still win.
    const host = getRoomHostId({
      id: "match1",
      player1Id: "player1",
      player2Id: "player2",
      roomCodeSetById: "player2",
    });
    expect(host).toBe("player2");
  });
});

describe("rematch chain live pricing", () => {
  // p1 fresh, p2 established and higher-rated — the setup behind the +272
  // opener that a frozen baseline kept re-paying.
  const fresh: RatingState = { rating: 1500, rd: 350, volatility: 0.06 };
  const established: RatingState = { rating: 1673, rd: 100, volatility: 0.06 };

  function runChain(results: readonly (0 | 1)[], startP1: RatingState, startP2: RatingState) {
    let p1 = startP1;
    let p2 = startP2;
    const prior: { p1Won: boolean }[] = [];
    const p1Moves: number[] = [];
    for (let i = 0; i < results.length; i++) {
      const score = results[i];
      const before = p1.rating;
      const next = nextRatingStates(RatingAlgorithm.GLICKO2, p1, p2, score, 10 + i, 10 + i, { prior });
      p1Moves.push(next.p1.rating - before);
      p1 = next.p1;
      p2 = next.p2;
      prior.push({ p1Won: score === 1 });
    }
    return { p1Moves, total: p1Moves.reduce((sum, m) => sum + m, 0) };
  }

  it("matches a normal single set on the chain's first result", () => {
    const chained = nextRatingStates(RatingAlgorithm.GLICKO2, fresh, established, 1, 10, 10, { prior: [] });
    const normal = nextRatingStates(RatingAlgorithm.GLICKO2, fresh, established, 1, 10, 10, null);
    expect(chained.p1.rating).toBeCloseTo(normal.p1.rating, 9);
    expect(chained.p2.rating).toBeCloseTo(normal.p2.rating, 9);
  });

  it("prices a repeated win below the schedule alone, because the live price also shrinks", () => {
    const { p1Moves } = runChain([1, 1, 1], fresh, established);
    // The schedule alone would make the 2nd win exactly 0.75x the 1st. Live
    // pricing puts it strictly below that, since RD has already fallen and the
    // rating gap widened. This is the assertion a frozen baseline would fail.
    expect(p1Moves[1]).toBeLessThan(p1Moves[0] * REMATCH_COMPOUNDING_FACTOR);
    expect(p1Moves[2]).toBeLessThan(p1Moves[1]);
  });

  it("keeps decaying over a long run instead of re-paying the opener", () => {
    const { p1Moves, total } = runChain([1, 1, 1, 1, 1, 1, 1, 1, 1, 1], fresh, established);
    for (let i = 1; i < p1Moves.length; i++) {
      expect(p1Moves[i]).toBeLessThan(p1Moves[i - 1]);
    }
    // Even the geometric schedule caps a run at ~4x the opener; live pricing
    // keeps ten straight wins comfortably under that.
    expect(total).toBeLessThan(p1Moves[0] * 4);
  });
});
