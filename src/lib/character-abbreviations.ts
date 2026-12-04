import type { SmashCharacter } from "@/lib/characters";

// Short label for a fighter's badge (see CharacterBadge). Curated rather than
// derived: the roster has 87 entries but only a handful of unused first
// letters, so "first letter of each word" collides constantly — four fighters
// start with "Mii", five with "L", nine with "P". Every entry here is one to
// three characters and unique across SMASH_CHARACTERS so a badge identifies
// exactly one fighter; character-abbreviations.test.ts enforces both.
//
// Convention: one letter for the most recognizable name on that letter (Mario,
// Link, Sonic, Pikachu, Kirby, Kirby's king gets DDD), then the shortest form
// that reads as the fighter — usually a vowel-drop (WLF, CLD, SHK) or the
// fighter's own tag (ZSS, DK, CF, WFT).
export const CHARACTER_BADGE_ABBREVIATIONS: Partial<Record<SmashCharacter, string>> = {
  Mario: "M",
  "Donkey Kong": "DK",
  Link: "L",
  Samus: "SAM",
  "Dark Samus": "DS",
  Yoshi: "Y",
  Kirby: "K",
  Fox: "F",
  Pikachu: "P",
  Luigi: "LUI",
  Ness: "N",
  "Captain Falcon": "CF",
  Jigglypuff: "JIG",
  Peach: "PEA",
  Daisy: "D",
  Bowser: "B",
  "Ice Climbers": "IC",
  Sheik: "SHK",
  Zelda: "Z",
  "Dr. Mario": "DR",
  Pichu: "PIC",
  Falco: "FAL",
  Marth: "MRT",
  Lucina: "LUC",
  "Young Link": "YL",
  Ganondorf: "G",
  Mewtwo: "MEW",
  Roy: "ROY",
  Chrom: "CHR",
  "Mr. Game & Watch": "GW",
  "Meta Knight": "MK",
  Pit: "PIT",
  "Dark Pit": "DP",
  "Zero Suit Samus": "ZSS",
  Wario: "W",
  Snake: "SNK",
  Ike: "I",
  "Pokémon Trainer": "PT",
  "Diddy Kong": "DID",
  Lucas: "LCS",
  Sonic: "S",
  "King Dedede": "DDD",
  Olimar: "O",
  Lucario: "LCR",
  "R.O.B.": "ROB",
  "Toon Link": "TL",
  Wolf: "WLF",
  Villager: "V",
  "Mega Man": "MM",
  "Wii Fit Trainer": "WFT",
  "Rosalina & Luma": "ROS",
  "Little Mac": "LM",
  Greninja: "GRN",
  "Mii Brawler": "MB",
  "Mii Swordfighter": "MS",
  "Mii Gunner": "MG",
  Palutena: "PAL",
  "Pac-Man": "PAC",
  Robin: "RBN",
  Shulk: "SHU",
  "Bowser Jr.": "BJ",
  "Duck Hunt": "DH",
  Ryu: "R",
  Ken: "KEN",
  Cloud: "CLD",
  Corrin: "COR",
  Bayonetta: "BAY",
  Inkling: "INK",
  Ridley: "RID",
  Simon: "SIM",
  Richter: "RIC",
  "King K. Rool": "KKR",
  Isabelle: "ISA",
  Incineroar: "INC",
  "Piranha Plant": "PP",
  Joker: "JOK",
  Hero: "H",
  "Banjo & Kazooie": "BK",
  Terry: "T",
  Byleth: "BYL",
  "Min Min": "MIN",
  Steve: "STE",
  Sephiroth: "SEP",
  "Pyra/Mythra": "PM",
  Kazuya: "KAZ",
  Sora: "SOR",
  Random: "RND",
};

// Names from stale historical data (recorded before a roster rename) have no
// curated label, so they fall back to their first letters.
function derivedInitials(name: string) {
  const words = name
    .replace(/[().]/g, "")
    .split(/[\s&/-]+/)
    .filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return name.slice(0, 3).toUpperCase();
}

export function characterAbbreviation(name: string): string {
  return (CHARACTER_BADGE_ABBREVIATIONS as Record<string, string>)[name] ?? derivedInitials(name);
}
