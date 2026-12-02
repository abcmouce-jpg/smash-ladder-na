// Self-declared minimum time before the same two players can be paired
// again. Same both-sides-must-cover-it logic as match distance/rating gap:
// matching requires the time since these two last played to clear BOTH
// sides' chosen cooldown, not just whoever queues second.
//
// "Anytime" (stored as 0 hours) is an explicit opt-in that skips the wait.
// A null stored value is NOT anytime — it is a player who never picked a
// value (or a legacy row), read as the 1-hour default so the setting does not
// quietly opt anyone into back-to-back rematches.
//
// WARNING: removing or renumbering a value here orphans anyone already
// storing it — see the equivalent warning on MATCH_DISTANCE_PRESETS in
// regions.ts. Any future change MUST ship with a migration for existing
// stored values.
import type { Lang } from "@/lib/lang";

export const ANYTIME_REMATCH_COOLDOWN_HOURS = 0;

export const REMATCH_COOLDOWN_PRESETS: readonly { label: Record<Lang, string>; hours: number }[] = [
  { label: { en: "Wait 24 hours", es: "Esperar 24 horas" }, hours: 24 },
  { label: { en: "Wait 12 hours", es: "Esperar 12 horas" }, hours: 12 },
  { label: { en: "Wait 6 hours", es: "Esperar 6 horas" }, hours: 6 },
  { label: { en: "Wait 3 hours", es: "Esperar 3 horas" }, hours: 3 },
  { label: { en: "Wait 1 hour", es: "Esperar 1 hora" }, hours: 1 },
  {
    label: { en: "Rematches allowed anytime", es: "Revanchas en cualquier momento" },
    hours: ANYTIME_REMATCH_COOLDOWN_HOURS,
  },
];

// The default for a player who has not chosen a cooldown (stored null), and
// the wait a legacy null is read as. Deliberately not derived from the
// presets: the "Anytime" preset is an explicit opt-in, not the default.
export const DEFAULT_REMATCH_COOLDOWN_HOURS = 1;

export const MAX_REMATCH_COOLDOWN_HOURS = Math.max(...REMATCH_COOLDOWN_PRESETS.map((preset) => preset.hours));

// A null stored value means the player never picked a cooldown; read it as
// the default 1-hour wait rather than treating it as "anytime".
export function rematchCooldownAllows(
  lastMatchAt: Date | undefined,
  cooldownHoursA: number | null,
  cooldownHoursB: number | null,
) {
  if (!lastMatchAt) return true;
  const requiredHours = Math.max(
    cooldownHoursA ?? DEFAULT_REMATCH_COOLDOWN_HOURS,
    cooldownHoursB ?? DEFAULT_REMATCH_COOLDOWN_HOURS,
  );
  const elapsedHours = (Date.now() - lastMatchAt.getTime()) / (60 * 60 * 1000);
  return elapsedHours >= requiredHours;
}
