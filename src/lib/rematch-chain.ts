/**
 * The decay schedule for a continuous rematch chain — two players who keep
 * pressing "Rematch" instead of requeueing for a fresh opponent.
 *
 * Without a schedule, the same two players could grind the same set and move
 * their ratings by the full amount every time. Each *subsequent* result of the
 * same type in one chain is therefore worth a constant fraction of the one
 * before it: the first win is worth 1x, the second 0.75x, the third 0.5625x,
 * and so on.
 *
 * The counting is by result type, not by match order, on purpose. A
 * streak-based "reset the multiplier on a loss" rule would let a player
 * alternate win/loss/win/loss to stay at full value forever; counting wins and
 * losses independently means the 2nd win is always 0.75x however many losses
 * were interleaved.
 *
 * This module only supplies the *weight* of each result. The *price* a weight
 * scales — what one full-value set against this opponent is worth — is computed
 * by the caller from the live rating (see nextRatingStates in matches.ts). So a
 * chain is damped twice over: by this schedule, and by RD shrinking / the
 * rating gap widening as the pair plays on. Both sides are priced from the same
 * live states, so a chain stays close to zero-sum rather than minting rating.
 */

/** Fraction of the previous result's value each further result of the same type is worth. */
export const REMATCH_COMPOUNDING_FACTOR = 0.75;

/**
 * How far back a run of the same pair counts as a chain. Beyond this, a match
 * against the same opponent is priced as an ordinary set again — the schedule
 * exists to stop a single sitting of grinding, not to punish two people who
 * happen to play each other most days.
 */
export const REMATCH_CHAIN_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Weight of the `nth` result of one type in a chain (1-indexed). The first
 * win/loss is worth 1, the second 0.75, the third 0.5625, etc. Non-positive
 * input is worth nothing, which lets callers pass a raw count without a guard.
 */
export function rematchResultWeight(nth: number): number {
  if (nth <= 0) return 0;
  return REMATCH_COMPOUNDING_FACTOR ** (nth - 1);
}
