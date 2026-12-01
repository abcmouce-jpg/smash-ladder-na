// Self-declared minimum time before the same two players can be paired
// again. Same both-sides-must-cover-it logic as match distance/rating gap:
// matching requires the time since these two last played to clear BOTH
// sides' chosen cooldown, not just whoever queues second.
//
// There is no "anytime" option. The lobby used to offer one (stored as null),
// but that let the same pair queue into each other back to back and grind the
// queue; the shortest window is now 1 hour, and a legacy null is treated as
// that minimum (the migration also rewrites existing nulls to 1).
//
// WARNING: removing or renumbering a value here orphans anyone already
// storing it — see the equivalent warning on MATCH_DISTANCE_PRESETS in
// regions.ts. Any future change MUST ship with a migration for existing
// stored values.
import type { Lang } from "@/lib/lang";

export const REMATCH_COOLDOWN_PRESETS: readonly { label: Record<Lang, string>; hours: number }[] = [
  { label: { en: "Wait 24 hours", es: "Esperar 24 horas" }, hours: 24 },
  { label: { en: "Wait 12 hours", es: "Esperar 12 horas" }, hours: 12 },
  { label: { en: "Wait 6 hours", es: "Esperar 6 horas" }, hours: 6 },
  { label: { en: "Wait 3 hours", es: "Esperar 3 horas" }, hours: 3 },
  { label: { en: "Wait 1 hour", es: "Esperar 1 hora" }, hours: 1 },
];

export const MIN_REMATCH_COOLDOWN_HOURS = Math.min(...REMATCH_COOLDOWN_PRESETS.map((preset) => preset.hours));

export const MAX_REMATCH_COOLDOWN_HOURS = Math.max(...REMATCH_COOLDOWN_PRESETS.map((preset) => preset.hours));

// A null stored value predates the removal of "anytime"; treat it as the
// shortest selectable window rather than silently skipping the check.
export function rematchCooldownAllows(
  lastMatchAt: Date | undefined,
  cooldownHoursA: number | null,
  cooldownHoursB: number | null,
) {
  if (!lastMatchAt) return true;
  const requiredHours = Math.max(
    cooldownHoursA ?? MIN_REMATCH_COOLDOWN_HOURS,
    cooldownHoursB ?? MIN_REMATCH_COOLDOWN_HOURS,
  );
  const elapsedHours = (Date.now() - lastMatchAt.getTime()) / (60 * 60 * 1000);
  return elapsedHours >= requiredHours;
}
