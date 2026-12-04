import { describe, it, expect } from "vitest";
import { REMATCH_COMPOUNDING_FACTOR, rematchResultWeight } from "@/lib/rematch-chain";

describe("rematch chain schedule", () => {
  it("keeps the first result at full value and compounds each repeat", () => {
    expect(rematchResultWeight(1)).toBe(1);
    expect(rematchResultWeight(2)).toBe(REMATCH_COMPOUNDING_FACTOR);
    expect(rematchResultWeight(3)).toBeCloseTo(REMATCH_COMPOUNDING_FACTOR ** 2);
    expect(rematchResultWeight(0)).toBe(0);
  });

  it("counts wins and losses independently, so a win after a loss is still a 2nd win", () => {
    // The caller passes the per-type occurrence number; alternating results do
    // not reset a streak, which is what stops win/loss ping-pong from holding
    // the multiplier at 1x forever.
    expect(rematchResultWeight(2)).toBeLessThan(rematchResultWeight(1));
  });
});
