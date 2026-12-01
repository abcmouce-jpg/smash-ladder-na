import { after } from "next/server";
import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { MatchStatus, RatingAlgorithm, UserStatus } from "@/generated/prisma/enums";
import { DELETED_USERNAME } from "@/lib/account";
import { sendDiscordDMsSequentially } from "@/lib/discord-bot";
import { stripTierRolesForDiscordIds } from "@/lib/tier-roles";
import { isNotificationEnabled } from "@/lib/notifications";
import { GLICKO2_INITIAL_RATING, GLICKO2_INITIAL_RD, GLICKO2_INITIAL_VOLATILITY } from "@/lib/glicko2";
import { formatRating } from "@/lib/rating-format";
import { LEADERBOARD_MIN_GAMES, type Achievement } from "@/lib/rank-tier";
import { dayKeyInTimeZone, zonedTimeToUtc } from "@/lib/timezone";
import { RATING_SYSTEM } from "@/lib/site";

// Pre-season launch announcement, shown site-wide until this passes.
// -04:00 is ET's summer (EDT) offset — update if this ever needs to move
// past a DST boundary.
export const PRE_SEASON_STARTS_AT = new Date("2026-07-25T18:00:00-04:00");

export const PRE_SEASON_NAME = "Preseason";

// Every season runs a fixed 2 months. A newly created season is stamped with
// a scheduledEndAt of 8pm ET on the 25th two months out (see nextSeasonEndAt),
// so the finalize cron rolls it over on its own with no manual step (see
// endActiveSeasonIfDue).
export const SEASON_DURATION_MONTHS = 2;

// The preseason runs the same fixed length as any other season; kept as its
// own name because the preseason copy on the leaderboard/rules pages reads it
// that way.
export const PRE_SEASON_DURATION_MONTHS = SEASON_DURATION_MONTHS;

// The preseason's announced end, pinned to 2pm ET on the day that 2 months out
// lands rather than deriving it from PRE_SEASON_STARTS_AT's own 6pm ET time of
// day. Used as the preseason's scheduledEndAt (see launchPreSeasonIfDue).
export const PRE_SEASON_EXPECTED_END_AT = new Date("2026-09-25T14:00:00-04:00");

// Whole-month arithmetic that keeps the day-of-month and time of day, clamping
// to the target month's last day (Jan 31 + 1 month → Feb 28) instead of letting
// Date roll over into the following month.
export function addMonths(date: Date, months: number): Date {
  const day = date.getUTCDate();
  const shifted = new Date(date);
  shifted.setUTCDate(1); // park on the 1st so the month shift can't overflow
  shifted.setUTCMonth(shifted.getUTCMonth() + months);
  const lastDayOfTargetMonth = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0)).getUTCDate();
  shifted.setUTCDate(Math.min(day, lastDayOfTargetMonth));
  return shifted;
}

// The time of day (in the ladder's reference timezone) every season is
// scheduled to end at. Pinned rather than inherited from the rollover instant
// so a cron tick that fires a little late can't shift the announcement.
const SEASON_END_HOUR_ET = 20;

// The default scheduledEndAt for a season that starts (rolls over) at `start`:
// 8pm ET on the same day-of-month, SEASON_DURATION_MONTHS later. Rollovers land
// on the 25th, so seasons end on the 25th every other month. The wall clock is
// pinned to 8pm ET via zonedTimeToUtc (which resolves the EST/EDT offset for
// the target date) instead of reusing `start`'s own UTC time of day, which
// would drift an hour across a DST boundary.
export function nextSeasonEndAt(start: Date): Date {
  const [year, month, day] = dayKeyInTimeZone(start).split("-").map(Number);
  // addMonths preserves the day-of-month (clamping to the target month's last
  // day), run here against the start's ET calendar date rather than its raw
  // UTC fields.
  const target = addMonths(new Date(Date.UTC(year, month - 1, day)), SEASON_DURATION_MONTHS);
  return zonedTimeToUtc({
    year: target.getUTCFullYear(),
    month: target.getUTCMonth() + 1,
    day: target.getUTCDate(),
    hour: SEASON_END_HOUR_ET,
  });
}

// The announced restart: the instant the rollover the off-season held back is
// allowed to fire — and so, since isQueueClosed in lib/lobby keys off the
// rollover having landed, the instant play resumes. Lined up with the finalize
// cron's 8pm ET tick (see vercel.json), which is also the hour every season is
// scheduled to end.
//
// Pinned here rather than gated on a QUEUE_CLOSED environment variable, which
// is how the off-season started out. An environment variable only takes effect
// on a redeploy, so reopening needed someone to both remove it and ship — and
// because the finalize cron held the rollover for as long as it was set,
// Season 1's rollover, due 2026-11-26, sat unfired for five days with nothing
// reporting that it had. An instant restarts the ladder on its own, at a time
// that can be announced in advance, the same shape as PRE_SEASON_STARTS_AT.
export const RESTART_ROLLOVER_AT = new Date("2026-12-01T20:00:00-05:00");

// Season 2 runs 2.5 months rather than the standard SEASON_DURATION_MONTHS,
// decided when the restart above was scheduled. Pinned because addMonths does
// whole-month arithmetic and cannot express the half — and applied only to the
// rollover the closed queue held back, never to a season that reaches its end
// on its own schedule.
export const HELD_ROLLOVER_NEXT_END_AT = new Date("2027-02-14T20:00:00-05:00");

export function hasPreSeasonStarted() {
  return Date.now() >= PRE_SEASON_STARTS_AT.getTime();
}

// When the active season is expected to end, for display (the leaderboard's
// countdown) and for endActiveSeasonIfDue's auto-rollover check — null when
// there's nothing to count down to. A season's endsAt is only ever stamped
// once it's actually over (endActiveSeasonAndStartNext); scheduledEndAt is
// the announced rollover time for a still-active season, set at creation
// (see the admin Seasons form) so a countdown and auto-rollover both work
// for any season, not just the preseason.
export function getSeasonEndsAt(season: { endsAt: Date | null; scheduledEndAt: Date | null }): Date | null {
  return season.endsAt ?? season.scheduledEndAt;
}

// Split out from the SeasonEndingBanner server component so its render body
// never calls Date.now() directly — components must stay pure per React's
// rules, even server-only ones.
export function isWithinSeasonEndingWindow(endsAt: Date, windowMs: number, now = new Date()) {
  return endsAt.getTime() - now.getTime() <= windowMs;
}

// Ending a season resets EVERYONE's rating, and enough people hold ADMIN
// (mostly for community/promotion reasons, not moderation) that this narrows
// who can trigger it, independent of the ADMIN/MOD role check.
//
// A list rather than the single SEASON_MANAGER_USER_ID it started as, for the
// same reason ROLE_MANAGER_USER_IDS is one: season timing has to be workable
// by more than one person, who are rarely online together. The old singular
// variable is still read so an instance that sets it keeps working.
//
// Unset — neither variable — means any MOD/ADMIN can, which is what a new
// instance wants before it has staff to narrow down to.
export const SEASON_MANAGER_USER_IDS = [
  ...(process.env.SEASON_MANAGER_USER_IDS ?? "").split(","),
  process.env.SEASON_MANAGER_USER_ID ?? "",
]
  .map((id) => id.trim())
  .filter(Boolean);

export function canManageSeasons(userId: string) {
  return SEASON_MANAGER_USER_IDS.length === 0 || SEASON_MANAGER_USER_IDS.includes(userId);
}

// Which rating system a newly-started season runs on. Every season created from
// here on starts fresh on Glicko-2 (see endActiveSeasonAndStartNext); a season
// that's already running keeps whatever its own `algorithm` column says, so
// this never rewrites the current season. Flip back to ELO to make the next
// rollover produce an Elo season again.
export const NEXT_SEASON_ALGORITHM =
  RATING_SYSTEM === "smashmate"
    ? RatingAlgorithm.SMASHMATE
    : RATING_SYSTEM === "elo"
      ? RatingAlgorithm.ELO
      : RatingAlgorithm.GLICKO2;

export async function getActiveSeason() {
  return prisma.season.findFirst({
    where: { endsAt: null },
    orderBy: { startsAt: "desc" },
  });
}

// Used at match-confirm time; creates Season 1 on first use so the app
// doesn't need a manual setup step before matches can be rated. The algorithm
// is passed explicitly: Season.algorithm's column default is ELO, which is
// not what any instance configured today actually wants.
export async function ensureActiveSeason() {
  const existing = await getActiveSeason();
  if (existing) return existing;
  return prisma.season.create({ data: { name: "Season 1", algorithm: NEXT_SEASON_ALGORITHM } });
}

/**
 * Changes the algorithm the season that is already running is rated with.
 *
 * NEXT_SEASON_ALGORITHM only decides what a season gets at creation, so an
 * instance that changes RATING_SYSTEM mid-season keeps rating matches with
 * whatever its current season recorded — invisibly, since nothing on the site
 * contradicts the new setting. That is how Japan opened Season 1 on ELO's
 * tapering K after deciding on Smashmate's flat one.
 *
 * Only while the season has rated nothing. Past that point the ratings on the
 * board were produced by the old math and every new one would be produced by
 * the new, which is not a ladder — ending the season and starting the next on
 * the new algorithm is the operation for that, and it already exists.
 */
export async function setActiveSeasonAlgorithm(algorithm: RatingAlgorithm) {
  const active = await getActiveSeason();
  if (!active) throw new Error("No active season");
  if (active.algorithm === algorithm) return active;

  // A set where BOTH sides queued as practicing moved no ladder rating —
  // applyEloAndConfirm writes practiceRating for a practicing side and leaves
  // rating alone — so it must not freeze the choice. Which matters in
  // practice: trying the queue end to end on a new instance is exactly what
  // someone does before deciding the season is set up right, and practice
  // mode is how they do it without touching the board.
  const ratedCount = await prisma.ratingMatch.count({
    where: {
      seasonId: active.id,
      status: MatchStatus.CONFIRMED,
      NOT: { player1IsPracticing: true, player2IsPracticing: true },
    },
  });
  if (ratedCount > 0) {
    throw new Error(
      `${active.name} has already rated ${ratedCount} ${ratedCount === 1 ? "set" : "sets"} with ${active.algorithm} — ` +
        "end the season and start the next one on the new algorithm instead",
    );
  }

  return prisma.season.update({ where: { id: active.id }, data: { algorithm } });
}

export async function listPastSeasons() {
  return prisma.season.findMany({
    where: { endsAt: { not: null } },
    orderBy: { startsAt: "desc" },
  });
}

const PLACEMENT_MEDAL = ["🥇", "🥈", "🥉"];
const PLACEMENT_LABEL = ["Champion", "Runner-up", "3rd Place"];

// SeasonStanding rows are written once at rollover (endActiveSeasonAndStartNext)
// and never touched again — the only place a season's outcome survives once
// ratings reset back to 1500 for everyone. Surfaced as Achievement-shaped
// entries (see rank-tier.ts) so a top-3 finish shows up in the same profile
// achievements grid as everything else, instead of needing its own section —
// always achieved:true since a row only exists here if it was actually earned.
// The preseason gets one more on top: EVERY standing row, not just top-3, is
// also a "Preseason Participant" badge — being there for the very first one
// is worth commemorating regardless of where you placed, unlike a normal
// season's rank medals.
export async function getPlayerSeasonAchievements(userId: string): Promise<Achievement[]> {
  const standings = await prisma.seasonStanding.findMany({
    where: {
      userId,
      OR: [{ rank: { lte: 3 } }, { season: { name: PRE_SEASON_NAME } }],
    },
    orderBy: { season: { startsAt: "desc" } },
    include: { season: { select: { name: true } } },
  });

  const achievements: Achievement[] = [];
  for (const s of standings) {
    if (s.rank <= 3) {
      achievements.push({
        id: `season-${s.seasonId}-rank${s.rank}`,
        label: `${PLACEMENT_MEDAL[s.rank - 1]} ${s.season.name} ${PLACEMENT_LABEL[s.rank - 1]}`,
        description: `Finished rank ${s.rank} of ${s.season.name}, final rating ${formatRating(s.finalRating)}.`,
        achieved: true,
      });
    }
    if (s.season.name === PRE_SEASON_NAME) {
      achievements.push({
        id: `season-${s.seasonId}-preseason-participant`,
        label: "Preseason Participant",
        description: "Played enough ranked sets during the Preseason to make the final standings.",
        achieved: true,
      });
    }
  }
  return achievements;
}

// Standings can run long (the preseason snapshots everyone who cleared the
// games-played floor), so the archive page pages through them. `totalCount`
// comes back alongside the page so the pager can render without a second
// count query in the caller. Rows are written once at rollover and never
// touched again, so a concurrent write splitting the two queries isn't a
// concern here. Excludes deleted accounts — same as the live leaderboard —
// so a self-deletion doesn't leave a dangling "Deleted User" row sitting in
// a historical top finish.
export async function getSeasonStandings(seasonId: string, pagination: { skip?: number; take?: number } = {}) {
  const where = { seasonId, user: { username: { not: DELETED_USERNAME } } };
  const [standings, totalCount] = await Promise.all([
    prisma.seasonStanding.findMany({
      where,
      orderBy: { rank: "asc" },
      include: { user: { select: { id: true, username: true } } },
      skip: pagination.skip,
      take: pagination.take,
    }),
    prisma.seasonStanding.count({ where }),
  ]);

  return { standings, totalCount };
}

// Matches still open at rollover would otherwise get stamped with the *new*
// season's id and Elo'd against the post-reset 1500 baseline the moment
// they're confirmed (seasonId and rating are both read fresh at confirm
// time — see applyEloAndConfirm) — silently corrupting the new season's
// opening ratings with a result that started under the old one. Cancelling
// them here, in the same transaction as the reset, closes that window
// completely. No cancelCount/wired-trust impact either side — same as
// requestMutualCancel, this isn't either player's fault.
async function cancelUnresolvedMatches(tx: Prisma.TransactionClient) {
  const unresolved = await tx.ratingMatch.findMany({
    where: {
      status: {
        in: [MatchStatus.PENDING_REPORT, MatchStatus.REPORTED, MatchStatus.DISPUTED],
      },
    },
    select: { id: true },
  });
  if (unresolved.length === 0) return;

  await tx.ratingMatch.updateMany({
    where: { id: { in: unresolved.map((m) => m.id) } },
    data: { status: MatchStatus.CANCELLED },
  });
}

// Snapshots the current leaderboard as this season's final standings, then
// resets rating/gamesPlayed (and the parallel practiceRating/practiceGamesPlayed
// track) for everyone so the next season starts fresh — a full reset rather
// than a soft regression toward the mean, to keep the rollover simple and
// predictable. cancelCount resets alongside gamesPlayed: the two are compared
// as a ratio (see isCancelSuspendThreshold), so leaving cancels at their old
// total while gamesPlayed drops to 0 would read as a 100% cancel rate and
// auto-suspend every player who'd ever cancelled. Every season runs a fixed 2
// months, so by default the next season is stamped with an 8pm-ET-on-the-25th
// rollover time (see nextSeasonEndAt) and keeps rolling over on its own. Pass
// nextScheduledEndAt to override that length for a deliberate one-off, or null
// to leave the next season manual-only. nextAlgorithm is stamped onto the new
// season and defaults to NEXT_SEASON_ALGORITHM (Glicko-2).
export async function endActiveSeasonAndStartNext(
  nextName?: string,
  now = new Date(),
  nextScheduledEndAt?: Date | null,
  nextAlgorithm: RatingAlgorithm = NEXT_SEASON_ALGORITHM,
) {
  const active = await getActiveSeason();
  if (!active) throw new Error("No active season");

  const standings = await prisma.user.findMany({
    where: { gamesPlayed: { gte: LEADERBOARD_MIN_GAMES } },
    orderBy: { rating: "desc" },
    select: { id: true, rating: true, gamesPlayed: true },
  });

  // "Players of the last season" = anyone who actually played a game before the
  // reset below zeroes gamesPlayed — captured up front so the rollover DM goes
  // to the whole season's playerbase, not just whoever had a match in flight at
  // the exact moment it ended.
  const lastSeasonPlayers = await prisma.user.findMany({
    where: { gamesPlayed: { gt: 0 }, status: { not: UserStatus.BANNED } },
    select: { discordId: true, notificationsDisabled: true },
  });

  const nextSeasonName = await prisma.$transaction(async (tx) => {
    await tx.season.update({ where: { id: active.id }, data: { endsAt: now } });

    if (standings.length > 0) {
      await tx.seasonStanding.createMany({
        data: standings.map((s, i) => ({
          seasonId: active.id,
          userId: s.id,
          finalRating: s.rating,
          gamesPlayed: s.gamesPlayed,
          rank: i + 1,
        })),
      });
    }

    // A fresh start: rating back to the 1500 baseline, and Glicko-2 state back
    // to maximum uncertainty so everyone begins the new season unrated. Elo
    // ignores rd/volatility, so resetting them here is harmless for an Elo
    // season and exactly right for the Glicko-2 one starting below.
    await tx.user.updateMany({
      data: {
        rating: GLICKO2_INITIAL_RATING,
        ratingDeviation: GLICKO2_INITIAL_RD,
        ratingVolatility: GLICKO2_INITIAL_VOLATILITY,
        gamesPlayed: 0,
        cancelCount: 0,
        practiceRating: GLICKO2_INITIAL_RATING,
        practiceRatingDeviation: GLICKO2_INITIAL_RD,
        practiceRatingVolatility: GLICKO2_INITIAL_VOLATILITY,
        practiceGamesPlayed: 0,
      },
    });

    // Excludes the preseason, which is named rather than numbered: counting it
    // would make the season after Season 1 come out "Season 3". nextName (the
    // admin form) still overrides.
    const numberedSeasonCount = await tx.season.count({ where: { name: { not: PRE_SEASON_NAME } } });
    const created = await tx.season.create({
      data: {
        name: nextName ?? `Season ${numberedSeasonCount + 1}`,
        startsAt: now,
        // Omitted → the standard 2-month season ending 8pm ET on the 25th;
        // explicit null → manual-only.
        scheduledEndAt: nextScheduledEndAt === undefined ? nextSeasonEndAt(now) : nextScheduledEndAt,
        algorithm: nextAlgorithm,
      },
      select: { name: true },
    });

    await cancelUnresolvedMatches(tx);
    return created.name;
  });

  // One announcement to the whole season's playerbase, not just the handful
  // whose match was in flight — the cancellation note covers those few without
  // singling them out. A bulk list, so it goes through
  // sendDiscordDMsSequentially (1s apart, see its comment) and is deferred past
  // the response/cron tick rather than awaited, so a large playerbase can't hold
  // up the rollover itself. after() throws outside a request scope (integration
  // tests, one-off scripts) — a deliberate no-op there.
  const recipients = lastSeasonPlayers
    .filter((player) => isNotificationEnabled(player, "DM_SEASON_ROLLOVER"))
    .map((player) => ({ discordId: player.discordId }));
  if (recipients.length > 0) {
    const message = `🔄 A new season has started — "${nextSeasonName}"! Ratings have reset for a fresh start. Any match still in progress when the last season ended was cancelled with no rating impact either way.`;
    try {
      after(() => sendDiscordDMsSequentially(recipients, message));
    } catch {
      // See comment above.
    }
  }

  // Tier roles track a player's CURRENT tier (see tier-roles.ts), and this
  // reset just put everyone back to provisional — so strip every tier role
  // from last season's players rather than let last season's roles linger
  // into the new one. Deferred like the DM above: a whole-playerbase fan-out
  // of Discord calls must not hold up the rollover itself. Players who sat
  // out last season but still carry an old role are caught by the per-match
  // sync on their next tiered match, or by scripts/reconcile-tier-roles.ts.
  const tierRoleRecipients = lastSeasonPlayers.map((player) => player.discordId);
  if (tierRoleRecipients.length > 0) {
    try {
      after(() => stripTierRolesForDiscordIds(tierRoleRecipients));
    } catch {
      // See comment above.
    }
  }
}

// The off-season hold the finalize cron gates the rollover on: a season whose
// announced end passed while play was closed waits for the restart instead of
// starting the next one on whatever tick happened to run. Inert once the
// restart is past, so it needs no condition on the season itself.
export function isRolloverHeld(now = new Date()) {
  return now < RESTART_ROLLOVER_AT;
}

// True only for the rollover the off-season held back: the season whose
// announced end sits behind the restart instant. Season 2's own end is past it,
// so the pin cannot leak into the seasons that follow, and the upper bound
// means a constant left in place too long can never stamp a season with an end
// that has already gone by (which would roll it over again on the next tick).
export function takesHeldRolloverLength(scheduledEndAt: Date, now: Date) {
  return now >= RESTART_ROLLOVER_AT && now < HELD_ROLLOVER_NEXT_END_AT && scheduledEndAt < RESTART_ROLLOVER_AT;
}

// Polled from the cron route on every tick. Fires the moment the active
// season's announced scheduledEndAt passes — false (no-op) for a season with
// no scheduledEndAt, which stays fully manual via the admin Seasons page.
export async function endActiveSeasonIfDue(now = new Date()) {
  const active = await getActiveSeason();
  if (!active?.scheduledEndAt || now < active.scheduledEndAt) return false;
  // The numbered default (see endActiveSeasonAndStartNext) already skips the
  // preseason in its count, so rolling the preseason over lands on "Season 1"
  // on its own; kept explicit because this is the one auto-triggered rollover
  // anyone is likely to see unattended.
  const nextName = active.name === PRE_SEASON_NAME ? "Season 1" : undefined;
  await endActiveSeasonAndStartNext(
    nextName,
    now,
    takesHeldRolloverLength(active.scheduledEndAt, now) ? HELD_ROLLOVER_NEXT_END_AT : undefined,
  );
  return true;
}

// Polled from the cron route on every tick. Whatever season was active
// beforehand (dev testing, pre-season tinkering) gets closed out and
// snapshotted like a normal season rollover the moment pre-season
// officially launches, so ratings/games-played reset to a clean slate for
// everyone right on schedule — no manual step needed.
// Idempotent: once the active season's startsAt is at/after
// PRE_SEASON_STARTS_AT, there's nothing left to launch.
//
// The preseason is scheduled to end at PRE_SEASON_EXPECTED_END_AT (passed as
// nextScheduledEndAt / scheduledEndAt below) so endActiveSeasonIfDue rolls it
// over on its own — the same announced-length mechanism every other season
// uses. Without it the preseason would be manual-only and sit past its
// announced end until someone ended it by hand.
export async function launchPreSeasonIfDue(now = new Date()) {
  if (now < PRE_SEASON_STARTS_AT) return false;
  const active = await getActiveSeason();
  if (active) {
    if (active.startsAt >= PRE_SEASON_STARTS_AT) return false;
    // The preseason stays on Elo regardless of NEXT_SEASON_ALGORITHM — it's a
    // fixed trial run whose framing predates Glicko-2, and the Glicko-2 season
    // that follows it is created by the normal rollover path below.
    await endActiveSeasonAndStartNext(PRE_SEASON_NAME, now, PRE_SEASON_EXPECTED_END_AT, RatingAlgorithm.ELO);
  } else {
    await prisma.season.create({
      data: {
        name: PRE_SEASON_NAME,
        startsAt: now,
        scheduledEndAt: PRE_SEASON_EXPECTED_END_AT,
      },
    });
  }
  return true;
}
