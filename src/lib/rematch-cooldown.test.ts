import { describe, it, expect } from "vitest";
import {
  ANYTIME_REMATCH_COOLDOWN_HOURS,
  DEFAULT_REMATCH_COOLDOWN_HOURS,
  rematchCooldownAllows,
} from "@/lib/rematch-cooldown";

describe("rematchCooldownAllows", () => {
  it("allows it when the two have never played", () => {
    expect(rematchCooldownAllows(undefined, 24, 24)).toBe(true);
  });

  // A null is a player who never picked a value, not an "anytime" opt-in:
  // it is read as the 1-hour default rather than skipping the check.
  it("treats a legacy null as the 1-hour default", () => {
    expect(DEFAULT_REMATCH_COOLDOWN_HOURS).toBe(1);
    const justNow = new Date();
    expect(rematchCooldownAllows(justNow, null, null)).toBe(false);

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    expect(rematchCooldownAllows(twoHoursAgo, null, null)).toBe(true);
  });

  it("allows back-to-back rematches when both sides chose anytime", () => {
    const justNow = new Date();
    expect(rematchCooldownAllows(justNow, ANYTIME_REMATCH_COOLDOWN_HOURS, ANYTIME_REMATCH_COOLDOWN_HOURS)).toBe(true);
  });

  it("still applies the other side's wait when only one chose anytime", () => {
    const justNow = new Date();
    // A allows anytime, but B is on the 1-hour default.
    expect(rematchCooldownAllows(justNow, ANYTIME_REMATCH_COOLDOWN_HOURS, null)).toBe(false);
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
