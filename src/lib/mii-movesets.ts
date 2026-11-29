// The three custom special moves each Mii fighter can choose for each of its
// four special slots, in the same order the moveset code uses (1, 2, 3).
//
// A Mii's moveset code is neutral/side/up/down, so a row here is one slot and
// a column is one digit. The label column in the helper modal comes from
// MII_MOVESET_SLOTS, and index + 1 is the digit a click writes.
//
// Names are the official English special-move names, the same convention the
// roster uses for fighters in both languages (see characterLabel).
import type { MiiCharacter } from "@/lib/characters";

export const MII_MOVESET_SLOTS = ["neutral", "side", "up", "down"] as const;

export type MiiMovesetSlot = (typeof MII_MOVESET_SLOTS)[number];

// Exactly three choices per slot — the digit a player enters for that slot.
export type MiiMoveChoices = readonly [string, string, string];

export const MII_MOVESETS: Record<MiiCharacter, Record<MiiMovesetSlot, MiiMoveChoices>> = {
  "Mii Brawler": {
    neutral: ["Shot Put", "Flashing Mach Punch", "Exploding Side Kick"],
    side: ["Onslaught", "Burning Dropkick", "Suplex"],
    up: ["Soaring Axe Kick", "Helicopter Kick", "Thrust Uppercut"],
    down: ["Head-On Assault", "Feint Jump", "Counter Throw"],
  },
  "Mii Swordfighter": {
    neutral: ["Gale Strike", "Shuriken of Light", "Blurring Blade"],
    side: ["Airborne Assault", "Gale Stab", "Chakram"],
    up: ["Stone Scabbard", "Skyward Slash Dash", "Hero's Spin"],
    down: ["Blade Counter", "Reversal Slash", "Power Thrust"],
  },
  "Mii Gunner": {
    neutral: ["Charge Blast", "Laser Blaze", "Grenade Launch"],
    side: ["Flame Pillar", "Stealth Burst", "Gunner Missile"],
    up: ["Lunar Launch", "Cannon Jump Kick", "Arm Rocket"],
    down: ["Echo Reflector", "Bomb Drop", "Absorbing Vortex"],
  },
};

// The moveset table for a Mii, or null for any other character. Kept as a
// function so a component holding a plain string can look it up without
// asserting the string is one of the three Mii names.
export function movesetFor(character: string): Record<MiiMovesetSlot, MiiMoveChoices> | null {
  return (MII_MOVESETS as Record<string, Record<MiiMovesetSlot, MiiMoveChoices>>)[character] ?? null;
}
