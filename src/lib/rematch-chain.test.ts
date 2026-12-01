import { describe, it, expect } from "vitest";
import {
  REMATCH_COMPOUNDING_FACTOR,
  rematchCumulativeDelta,
  rematchCumulativeWeight,
  rematchResultWeight,
} from "@/lib/rematch-chain";

// Sums a chain the same way the live rating does: each win/loss is worth its
// base delta times the weight of that many prior results of the same type.
function chainTotal(baseWin: number, baseLoss: number, sequence: readonly ("W" | "L")[]) {
  let wins = 0;
  let losses = 0;
  let total = 0;
  for (const result of sequence) {
    if (result === "W") {
      wins++;
      total += baseWin * rematchResultWeight(wins);
    } else {
      losses++;
      total += baseLoss * rematchResultWeight(losses);
    }
  }
  return { total, wins, losses };
}

function permutations(results: readonly ("W" | "L")[]): ("W" | "L")[][] {
  if (results.length <= 1) return [[...results]];
  return results.flatMap((result, index) =>
    permutations([...results.slice(0, index), ...results.slice(index + 1)]).map((rest) => [result, ...rest]),
  );
}

describe("rematch chain compounding", () => {
  it("keeps the first result at full value and compounds each repeat", () => {
    expect(rematchResultWeight(1)).toBe(1);
    expect(rematchResultWeight(2)).toBe(REMATCH_COMPOUNDING_FACTOR);
    expect(rematchResultWeight(3)).toBeCloseTo(REMATCH_COMPOUNDING_FACTOR ** 2);
    expect(rematchResultWeight(0)).toBe(0);
  });

  it("stacks the closed-form cumulative weight", () => {
    expect(rematchCumulativeWeight(0)).toBe(0);
    expect(rematchCumulativeWeight(1)).toBe(1);
    expect(rematchCumulativeWeight(4)).toBeCloseTo(1 + 0.75 + 0.5625 + 0.421875);
  });

  // The whole point: 4 wins and 1 loss totals the same in every order, so
  // "win 2, lose 1, win 2" matches "win 4 then lose 1" matches "lose 1 then
  // win 4". Base deltas are fixed at the chain start, which is what the live
  // rating uses (see nextRatingStates in matches.ts).
  it("makes a 4-1 record order-independent", () => {
    const baseWin = 12;
    const baseLoss = -12;
    const totals = new Set(
      permutations(["W", "W", "W", "W", "L"]).map((sequence) => chainTotal(baseWin, baseLoss, sequence).total),
    );
    expect(totals.size).toBe(1);
    const [only] = [...totals];
    expect(only).toBeCloseTo(rematchCumulativeDelta(baseWin, baseLoss, 4, 1));
  });

  it("pays four consecutive wins less than four ordinary wins", () => {
    const baseWin = 12;
    const fourInARow = chainTotal(baseWin, -baseWin, ["W", "W", "W", "W"]).total;
    expect(fourInARow).toBeLessThan(4 * baseWin);
    expect(fourInARow).toBeGreaterThan(baseWin);
  });

  it("weights losses on the same curve, so the pair's deltas stay mirrored", () => {
    // One player's k-th win is the other's k-th loss, so equal base magnitudes
    // yield exact negatives for the same sequence.
    const sequence: ("W" | "L")[] = ["W", "W", "L", "W", "L"];
    const winner = chainTotal(12, -12, sequence).total;
    const loser = chainTotal(
      12,
      -12,
      sequence.map((result) => (result === "W" ? "L" : "W")),
    ).total;
    expect(winner + loser).toBeCloseTo(0);
  });
});
