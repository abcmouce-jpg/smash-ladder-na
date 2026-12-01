import { describe, it, expect } from "vitest";
import { rematchCooldownAllows, MIN_REMATCH_COOLDOWN_HOURS } from "@/lib/rematch-cooldown";

describe("rematchCooldownAllows", () => {
  it("allows it when the two have never played", () => {
    expect(rematchCooldownAllows(undefined, 24, 24)).toBe(true);
  });

  // "Anytime" was removed: a legacy null now means the 1-hour minimum rather
  // than skipping the check entirely.
  it("treats a legacy null as the 1-hour minimum", () => {
    expect(MIN_REMATCH_COOLDOWN_HOURS).toBe(1);
    const justNow = new Date();
    expect(rematchCooldownAllows(justNow, null, null)).toBe(false);

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    expect(rematchCooldownAllows(twoHoursAgo, null, null)).toBe(true);
  });

  it("blocks a rematch before the cooldown elapses", () => {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    expect(rematchCooldownAllows(oneHourAgo, 12, null)).toBe(false);
  });

  it("allows a rematch once the cooldown elapses", () => {
    const thirteenHoursAgo = new Date(Date.now() - 13 * 60 * 60 * 1000);
    expect(rematchCooldownAllows(thirteenHoursAgo, 12, null)).toBe(true);
  });

  it("uses the stricter of the two sides' cooldowns", () => {
    const thirteenHoursAgo = new Date(Date.now() - 13 * 60 * 60 * 1000);
    // A is satisfied (12h), but B wants 24h — the pair isn't clear yet.
    expect(rematchCooldownAllows(thirteenHoursAgo, 12, 24)).toBe(false);
  });
});
