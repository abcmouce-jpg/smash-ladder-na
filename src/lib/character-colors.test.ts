import { describe, it, expect } from "vitest";
import { SMASH_CHARACTERS } from "@/lib/characters";
import {
  CHARACTER_BADGE_ACCENTS,
  CHARACTER_BADGE_COLORS,
  characterBadgeAccent,
  characterBadgeColor,
  characterBadgePalette,
  contrastRatio,
  readableTextColor,
} from "@/lib/character-colors";

const HEX = /^#[0-9a-f]{6}$/i;

describe("CHARACTER_BADGE_COLORS", () => {
  it("has a hex color for every roster character", () => {
    for (const character of SMASH_CHARACTERS) {
      expect(CHARACTER_BADGE_COLORS[character], character).toMatch(HEX);
    }
  });
});

describe("CHARACTER_BADGE_ACCENTS", () => {
  it("has a hex accent for every roster character", () => {
    for (const character of SMASH_CHARACTERS) {
      expect(CHARACTER_BADGE_ACCENTS[character], character).toMatch(HEX);
    }
  });

  it("keeps the accent distinct from the primary", () => {
    for (const character of SMASH_CHARACTERS) {
      expect(CHARACTER_BADGE_ACCENTS[character], character).not.toBe(CHARACTER_BADGE_COLORS[character]);
    }
  });

  // The chord is a hard edge with nothing between the two colors, so a pairing
  // of similar lightness reads as one flat circle.
  it("keeps the chord visible against the circle", () => {
    for (const character of SMASH_CHARACTERS) {
      const primary = CHARACTER_BADGE_COLORS[character] as string;
      const accent = CHARACTER_BADGE_ACCENTS[character] as string;
      expect(contrastRatio(primary, accent), character).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("characterBadgeColor", () => {
  it("matches the fighter rather than hashing the name", () => {
    expect(characterBadgeColor("Mario")).toBe("#dc2626");
    expect(characterBadgeColor("Donkey Kong")).toBe("#78350f");
    expect(characterBadgeColor("Pikachu")).toBe("#facc15");
  });

  it("falls back to a deterministic hex color for an unrecognized name", () => {
    const color = characterBadgeColor("Not A Real Fighter");
    expect(color).toMatch(HEX);
    expect(characterBadgeColor("Not A Real Fighter")).toBe(color);
  });
});

describe("characterBadgePalette", () => {
  it("returns the primary and accent for a fighter", () => {
    expect(characterBadgePalette("Sonic")).toEqual({ primary: "#1d4ed8", accent: "#f87171" });
  });

  it("returns a usable pair for an unrecognized name", () => {
    const palette = characterBadgePalette("Not A Real Fighter");
    expect(palette.primary).toMatch(HEX);
    expect(palette.accent).toMatch(HEX);
    expect(characterBadgeAccent("Not A Real Fighter")).toBe(palette.accent);
  });
});

describe("readableTextColor", () => {
  it("keeps white on dark fills", () => {
    expect(readableTextColor("#dc2626")).toBe("#ffffff");
    expect(readableTextColor("#0f172a")).toBe("#ffffff");
  });

  it("switches to black on light fills", () => {
    expect(readableTextColor("#facc15")).toBe("#000000");
    expect(readableTextColor("#fbcfe8")).toBe("#000000");
    expect(readableTextColor("#4ade80")).toBe("#000000");
  });

  it("gives every roster badge legible initials", () => {
    for (const character of SMASH_CHARACTERS) {
      const primary = CHARACTER_BADGE_COLORS[character] as string;
      expect(contrastRatio(primary, readableTextColor(primary)), character).toBeGreaterThanOrEqual(4.4);
    }
  });
});

describe("contrastRatio", () => {
  it("spans 1 to 21", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21);
    expect(contrastRatio("#123456", "#123456")).toBeCloseTo(1);
  });

  it("is symmetric", () => {
    expect(contrastRatio("#dc2626", "#facc15")).toBeCloseTo(contrastRatio("#facc15", "#dc2626"));
  });
});
