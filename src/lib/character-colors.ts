import type { SmashCharacter } from "@/lib/characters";

// The two colors behind a fighter's two-letter badge (see CharacterBadge): the
// primary fills the circle and the accent fills the circular segment under the
// chord at the bottom. Both are hand-picked, so a pair reads as that fighter —
// Mario red with blue overalls, DK brown with a red tie, Sonic blue with red
// shoes — instead of two arbitrary hues.
//
// Primaries are the characters' own colors rather than uniformly dark shades:
// Pikachu really is yellow, Peach really is pale pink. Legibility is handled
// separately by readableTextColor, which flips the initials to black on the
// light ones, so the palette does not have to be darkened for white text.
//
// Accents are one clear step away from their primary in lightness (a bright
// tint on a dark circle, a deep shade on a light one) — the chord is a hard
// edge, so a same-lightness accent would be invisible. character-colors.test.ts
// enforces that.
export const CHARACTER_BADGE_COLORS: Partial<Record<SmashCharacter, string>> = {
  Mario: "#dc2626",
  "Donkey Kong": "#78350f",
  Link: "#16a34a",
  Samus: "#ea580c",
  "Dark Samus": "#1e293b",
  Yoshi: "#4ade80",
  Kirby: "#f9a8d4",
  Fox: "#ea580c",
  Pikachu: "#facc15",
  Luigi: "#16a34a",
  Ness: "#dc2626",
  "Captain Falcon": "#1d4ed8",
  Jigglypuff: "#f472b6",
  Peach: "#fbcfe8",
  Daisy: "#fbbf24",
  Bowser: "#15803d",
  "Ice Climbers": "#0284c7",
  Sheik: "#4338ca",
  Zelda: "#7c3aed",
  "Dr. Mario": "#b91c1c",
  Pichu: "#fde68a",
  Falco: "#0369a1",
  Marth: "#2563eb",
  Lucina: "#3b82f6",
  "Young Link": "#15803d",
  Ganondorf: "#0f172a",
  Mewtwo: "#9333ea",
  Roy: "#dc2626",
  Chrom: "#1d4ed8",
  "Mr. Game & Watch": "#1e293b",
  "Meta Knight": "#312e81",
  Pit: "#0284c7",
  "Dark Pit": "#334155",
  "Zero Suit Samus": "#3b82f6",
  Wario: "#facc15",
  Snake: "#065f46",
  Ike: "#1d4ed8",
  "Pokémon Trainer": "#dc2626",
  "Diddy Kong": "#92400e",
  Lucas: "#dc2626",
  Sonic: "#1d4ed8",
  "King Dedede": "#dc2626",
  Olimar: "#ea580c",
  Lucario: "#1d4ed8",
  "R.O.B.": "#475569",
  "Toon Link": "#16a34a",
  Wolf: "#57534e",
  Villager: "#059669",
  "Mega Man": "#2563eb",
  "Wii Fit Trainer": "#34d399",
  "Rosalina & Luma": "#7dd3fc",
  "Little Mac": "#047857",
  Greninja: "#0e7490",
  "Mii Brawler": "#a8a29e",
  "Mii Swordfighter": "#78716c",
  "Mii Gunner": "#44403c",
  Palutena: "#6ee7b7",
  "Pac-Man": "#facc15",
  Robin: "#6d28d9",
  Shulk: "#dc2626",
  "Bowser Jr.": "#65a30d",
  "Duck Hunt": "#b45309",
  Ryu: "#dc2626",
  Ken: "#dc2626",
  Cloud: "#3730a3",
  Corrin: "#0891b2",
  Bayonetta: "#6b21a8",
  Inkling: "#c026d3",
  Ridley: "#7e22ce",
  Simon: "#b91c1c",
  Richter: "#2563eb",
  "King K. Rool": "#15803d",
  Isabelle: "#facc15",
  Incineroar: "#b91c1c",
  "Piranha Plant": "#65a30d",
  Joker: "#0f172a",
  Hero: "#1d4ed8",
  "Banjo & Kazooie": "#b45309",
  Terry: "#dc2626",
  Byleth: "#0f766e",
  "Min Min": "#16a34a",
  Steve: "#0e7490",
  Sephiroth: "#1e293b",
  "Pyra/Mythra": "#dc2626",
  Kazuya: "#7e22ce",
  Sora: "#dc2626",
  Random: "#64748b",
};

export const CHARACTER_BADGE_ACCENTS: Partial<Record<SmashCharacter, string>> = {
  Mario: "#93c5fd",
  "Donkey Kong": "#f87171",
  Link: "#facc15",
  Samus: "#a3e635",
  "Dark Samus": "#22d3ee",
  Yoshi: "#dc2626",
  Kirby: "#dc2626",
  Fox: "#a3e635",
  Pikachu: "#dc2626",
  Luigi: "#1e3a8a",
  Ness: "#facc15",
  "Captain Falcon": "#fb923c",
  Jigglypuff: "#0f766e",
  Peach: "#d97706",
  Daisy: "#c2410c",
  Bowser: "#fb923c",
  "Ice Climbers": "#f9a8d4",
  Sheik: "#e2e8f0",
  Zelda: "#facc15",
  "Dr. Mario": "#e2e8f0",
  Pichu: "#dc2626",
  Falco: "#facc15",
  Marth: "#facc15",
  Lucina: "#e2e8f0",
  "Young Link": "#facc15",
  Ganondorf: "#fb923c",
  Mewtwo: "#e9d5ff",
  Roy: "#facc15",
  Chrom: "#e2e8f0",
  "Mr. Game & Watch": "#e2e8f0",
  "Meta Knight": "#ef4444",
  Pit: "#facc15",
  "Dark Pit": "#c084fc",
  "Zero Suit Samus": "#facc15",
  Wario: "#7e22ce",
  Snake: "#94a3b8",
  Ike: "#f87171",
  "Pokémon Trainer": "#e2e8f0",
  "Diddy Kong": "#f87171",
  Lucas: "#facc15",
  Sonic: "#f87171",
  "King Dedede": "#facc15",
  Olimar: "#facc15",
  Lucario: "#22d3ee",
  "R.O.B.": "#f87171",
  "Toon Link": "#facc15",
  Wolf: "#f87171",
  Villager: "#e2e8f0",
  "Mega Man": "#22d3ee",
  "Wii Fit Trainer": "#047857",
  "Rosalina & Luma": "#a16207",
  "Little Mac": "#e2e8f0",
  Greninja: "#f9a8d4",
  "Mii Brawler": "#b91c1c",
  "Mii Swordfighter": "#93c5fd",
  "Mii Gunner": "#fbbf24",
  Palutena: "#a16207",
  "Pac-Man": "#dc2626",
  Robin: "#e2e8f0",
  Shulk: "#93c5fd",
  "Bowser Jr.": "#fde047",
  "Duck Hunt": "#4ade80",
  Ryu: "#e2e8f0",
  Ken: "#facc15",
  Cloud: "#cbd5e1",
  Corrin: "#facc15",
  Bayonetta: "#ef4444",
  Inkling: "#facc15",
  Ridley: "#fb923c",
  Simon: "#facc15",
  Richter: "#facc15",
  "King K. Rool": "#facc15",
  Isabelle: "#16a34a",
  Incineroar: "#facc15",
  "Piranha Plant": "#e2e8f0",
  Joker: "#ef4444",
  Hero: "#facc15",
  "Banjo & Kazooie": "#fb923c",
  Terry: "#facc15",
  Byleth: "#facc15",
  "Min Min": "#facc15",
  Steve: "#1e293b",
  Sephiroth: "#cbd5e1",
  "Pyra/Mythra": "#e2e8f0",
  Kazuya: "#f87171",
  Sora: "#facc15",
  Random: "#e2e8f0",
};

// Names from stale historical data (recorded before a roster rename) have no
// character to match, so they keep a stable color derived from the name.
const FALLBACK_PALETTE = [
  "#ef4444",
  "#f97316",
  "#f59e0b",
  "#65a30d",
  "#10b981",
  "#14b8a6",
  "#06b6d4",
  "#3b82f6",
  "#6366f1",
  "#8b5cf6",
  "#d946ef",
  "#ec4899",
] as const;

// Light tints, so the fallback chord still separates from its circle.
const FALLBACK_ACCENTS = ["#e2e8f0", "#facc15", "#22d3ee", "#fb923c", "#a3e635", "#f472b6"] as const;

function hashName(name: string) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return hash;
}

export function characterBadgeColor(name: string): string {
  const mapped = (CHARACTER_BADGE_COLORS as Record<string, string>)[name];
  if (mapped) return mapped;
  return FALLBACK_PALETTE[hashName(name) % FALLBACK_PALETTE.length];
}

export function characterBadgeAccent(name: string): string {
  const mapped = (CHARACTER_BADGE_ACCENTS as Record<string, string>)[name];
  if (mapped) return mapped;
  return FALLBACK_ACCENTS[hashName(name) % FALLBACK_ACCENTS.length];
}

export type CharacterBadgePalette = { primary: string; accent: string };

export function characterBadgePalette(name: string): CharacterBadgePalette {
  return { primary: characterBadgeColor(name), accent: characterBadgeAccent(name) };
}

function linearChannel(byte: number) {
  const c = byte / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => linearChannel(Number.parseInt(hex.slice(i, i + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// WCAG 2 contrast ratio, 1 (identical) to 21 (black on white).
export function contrastRatio(a: string, b: string): number {
  const [lighter, darker] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

// How much better black has to be before the initials give up white. White is
// the house style, and on mid-tones (blue-500, green-600) the two are within a
// few percent, so only fills that are genuinely light flip to black.
const BLACK_TEXT_MARGIN = 1.12;

// Black or white initials for a badge filled with `background`, whichever
// contrasts more — Pikachu yellow takes black, Mario red keeps white.
export function readableTextColor(background: string): "#000000" | "#ffffff" {
  const onBlack = contrastRatio(background, "#000000");
  const onWhite = contrastRatio(background, "#ffffff");
  return onBlack > onWhite * BLACK_TEXT_MARGIN ? "#000000" : "#ffffff";
}
