import { describe, it, expect } from "vitest";
import { MII_CHARACTERS } from "./characters";
import { MII_MOVESETS, MII_MOVESET_SLOTS, movesetFor } from "./mii-movesets";

describe("MII_MOVESETS", () => {
  it("covers exactly the three Mii fighters", () => {
    expect(Object.keys(MII_MOVESETS).sort()).toEqual([...MII_CHARACTERS].sort());
  });

  it("gives every Mii three named choices in every slot", () => {
    for (const character of MII_CHARACTERS) {
      const moveset = MII_MOVESETS[character];
      for (const slot of MII_MOVESET_SLOTS) {
        expect(moveset[slot]).toHaveLength(3);
        for (const move of moveset[slot]) {
          expect(move.trim()).not.toBe("");
        }
      }
    }
  });

  it("uses each slot's official move names", () => {
    expect(MII_MOVESETS["Mii Brawler"].neutral).toEqual(["Shot Put", "Flashing Mach Punch", "Exploding Side Kick"]);
    expect(MII_MOVESETS["Mii Swordfighter"].down).toEqual(["Blade Counter", "Reversal Slash", "Power Thrust"]);
    expect(MII_MOVESETS["Mii Gunner"].up).toEqual(["Lunar Launch", "Cannon Jump Kick", "Arm Rocket"]);
  });
});

describe("movesetFor", () => {
  it("returns the table for a Mii", () => {
    expect(movesetFor("Mii Gunner")).toBe(MII_MOVESETS["Mii Gunner"]);
  });

  it("returns null for a non-Mii or unknown character", () => {
    expect(movesetFor("Mario")).toBeNull();
    expect(movesetFor("")).toBeNull();
  });
});
