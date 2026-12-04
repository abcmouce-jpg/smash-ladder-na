import { describe, it, expect } from "vitest";
import { SMASH_CHARACTERS } from "@/lib/characters";
import { CHARACTER_BADGE_ABBREVIATIONS, characterAbbreviation } from "@/lib/character-abbreviations";

describe("CHARACTER_BADGE_ABBREVIATIONS", () => {
  it("has a label for every roster character", () => {
    for (const character of SMASH_CHARACTERS) {
      expect(CHARACTER_BADGE_ABBREVIATIONS[character], character).toMatch(/^[A-Z]{1,3}$/);
    }
  });

  // A badge is the fighter's only visual identifier in dense lists, so two
  // fighters must never share a label.
  it("gives every fighter a unique label", () => {
    const seen = new Map<string, string>();
    for (const character of SMASH_CHARACTERS) {
      const label = CHARACTER_BADGE_ABBREVIATIONS[character] as string;
      const clash = seen.get(label);
      expect(clash, `${character} and ${clash} both use ${label}`).toBeUndefined();
      seen.set(label, character);
    }
    expect(seen.size).toBe(SMASH_CHARACTERS.length);
  });
});

describe("characterAbbreviation", () => {
  it("uses the curated label for known fighters", () => {
    expect(characterAbbreviation("Mario")).toBe("M");
    expect(characterAbbreviation("Zero Suit Samus")).toBe("ZSS");
    expect(characterAbbreviation("Donkey Kong")).toBe("DK");
  });

  it("derives a label for an unrecognized name", () => {
    expect(characterAbbreviation("Not A Real Fighter")).toBe("NA");
    expect(characterAbbreviation("Zed")).toBe("ZED");
  });
});
