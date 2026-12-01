 /**
 * Compounding multiplier for a continuous rematch chain — two players who keep
 * pressing "Rematch" instead of requeueing for a fresh opponent.
 *
 * Without this, the same two players could grind the same set and move their
 * ratings by the full amount every time, and the winner would keep climbing
 * against an opponent whose rating (and therefore the expected score) the
 * ladder has already accounted for. Each *subsequent* result of the same type
 * in one chain is therefore worth a constant fraction of the one before it:
 * the first win is worth 1x, the second 0.75x, the third 0.5625x, and so on.
 *
 * The counting is by result type, not by match order, on purpose. That is what
 * makes the total order-independent: in any permutation of the same results,
 * the 1st win always gets 1x, the 2nd 0.75x, the 3rd 0.5625x, and the 1st
 * loss always gets its own 1x. So a 4-1 record nets the same whether the loss
 * comes first, last, or in the middle — win 2, lose 1, win 2 is identical to
 * win 4 then lose 1. A streak-based "reset the multiplier on a loss" rule
 * cannot have that property, which is why the index counts wins/losses rather
 * than consecutive results.
 *
 * Losses compound too: the pair's two deltas stay mirrored (the winner's k-th
 * win is the loser's k-th loss, same weight), so a chain stays close to
 * zero-sum instead of letting repeated wins mint rating out of nothing.
 */

/** Fraction of the previous result's value each further result of the same type is worth. */
export const REMATCH_COMPOUNDING_FACTOR = 0.75;

/**
 * Weight of the `nth` result of one type in a chain (1-indexed). The first
 * win/loss is worth 1, the second 0.75, the third 0.5625, etc. Non-positive
 * input is worth nothing, which lets callers pass a raw count without a guard.
 */
export function rematchResultWeight(nth: number): number {
  if (nth <= 0) return 0;
  return REMATCH_COMPOUNDING_FACTOR ** (nth - 1);
}

/**
 * Sum of the first `count` weights — the total multiplier applied to a chain
 * that has `count` results of one type. Kept as the closed geometric-series
 * form rather than a loop so the value is exact regardless of chain length.
 */
export function rematchCumulativeWeight(count: number): number {
  if (count <= 0) return 0;
  return (1 - REMATCH_COMPOUNDING_FACTOR ** count) / (1 - REMATCH_COMPOUNDING_FACTOR);
}

/**
 * A player's cumulative rating change across a chain, given the per-result
 * base deltas (what one ordinary win/loss against this opponent is worth) and
 * how many wins/losses the chain now contains. Because this depends only on
 * the two counts, any ordering of the same results produces the same total.
 */
export function rematchCumulativeDelta(baseWin: number, baseLoss: number, wins: number, losses: number): number {
  return baseWin * rematchCumulativeWeight(wins) + baseLoss * rematchCumulativeWeight(losses);
}
