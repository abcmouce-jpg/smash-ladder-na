import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { MatchMode, MatchStatus } from "@/generated/prisma/enums";
import { liftExpiredSuspension, isDeletedAccountUsername } from "@/lib/account";
import { isEffectiveSupporter, isEffectiveGoldSupporter } from "@/lib/supporters";
import { getActiveSeason } from "@/lib/seasons";
import { formatRating } from "@/lib/rating-format";
import { PROVISIONAL_GAMES_THRESHOLD } from "@/lib/rank-tier";
import { trackFor } from "@/lib/rating-track";
import type { StreamPlatform } from "@/lib/stream-links";
import { startOfDayInTimeZone } from "@/lib/timezone";

// The rating a player has ever reached, not their current one — same
// "achieved" semantics as computeAchievements' peak-based badges and
// hasPreviouslyReachedTier in rank-roles.ts. Used to gate tier-restricted
// actions (e.g. posting/claiming a Free Battle post above a rank) so a
// dip after reaching a tier doesn't take away access already earned.
export async function getPeakRating(userId: string): Promise<number | null> {
  const peak = await prisma.ratingHistory.aggregate({ where: { userId }, _max: { ratingAfter: true } });
  return peak._max.ratingAfter;
}

// Single-field lookup for callers that just need the region (e.g. Free
// Battle's distance filter) without pulling in getPlayerProfile's much
// heavier full-profile query.
export async function getUserRegion(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { region: true } });
  return user?.region ?? null;
}

// The first few sets of a season are the window where a player's rating isn't
// public yet (see isRatingVisible). Deciding what a single match-history row
// may show can't lean on the player's *current* status: that would blank a
// returning player's entire history the moment a new season resets their
// gamesPlayed, and would also expose their opening sets once they graduate.
// So the window is per-season — a match is private when it's in the ACTIVE
// season and falls among the player's first PROVISIONAL_GAMES_THRESHOLD on its
// track. Earlier seasons are always public: their numbers were public at the
// time and live on in the season standings.
//
// Two sets, because a value and a change have slightly different boundaries:
//   - changeIds: matches whose before→after (and delta) stay hidden — the whole
//     opening window, counted separately on each track (main, practice,
//     randitto).
//   - valueIds: matches whose *rating value* stays hidden — one fewer, since
//     the match that graduates the player produces the first public rating
//     (the number the current-rating gate starts showing at that point).
//     Ranked only; RatingHistory holds no practice or randitto rows.
export async function getHiddenRatingMatchIds(userId: string): Promise<{ changeIds: string[]; valueIds: string[] }> {
  const activeSeason = await getActiveSeason();
  if (!activeSeason) return { changeIds: [], valueIds: [] };

  const matches = await prisma.ratingMatch.findMany({
    where: {
      status: MatchStatus.CONFIRMED,
      seasonId: activeSeason.id,
      OR: [{ player1Id: userId }, { player2Id: userId }],
    },
    orderBy: [{ confirmedAt: "asc" }, { id: "asc" }],
    select: { id: true, mode: true, player1Id: true, player1IsPracticing: true, player2IsPracticing: true },
  });

  const changeIds: string[] = [];
  const valueIds: string[] = [];
  let ranked = 0;
  let practice = 0;
  let randitto = 0;
  for (const m of matches) {
    const practicing = m.player1Id === userId ? m.player1IsPracticing : m.player2IsPracticing;
    // Each track keeps its own opening window. Counting randitto alongside
    // ranked would let a player's first five randitto sets hide (or, once
    // they graduate, expose) main-ladder numbers they never played for.
    switch (trackFor(m.mode, practicing)) {
      case "practice":
        practice++;
        if (practice <= PROVISIONAL_GAMES_THRESHOLD) changeIds.push(m.id);
        break;
      case "randitto":
        randitto++;
        if (randitto <= PROVISIONAL_GAMES_THRESHOLD) changeIds.push(m.id);
        break;
      default:
        ranked++;
        if (ranked <= PROVISIONAL_GAMES_THRESHOLD) changeIds.push(m.id);
        if (ranked < PROVISIONAL_GAMES_THRESHOLD) valueIds.push(m.id);
    }
  }
  return { changeIds, valueIds };
}

export async function getPlayerProfile(userId: string, viewerIsModerator = false) {
  const player = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      discordUsername: true,
      hideDiscordUsername: true,
      avatarUrl: true,
      role: true,
      isSupporter: true,
      isGoldSupporter: true,
      supporterExpiresAt: true,
      rating: true,
      gamesPlayed: true,
      practiceRating: true,
      practiceGamesPlayed: true,
      randittoRating: true,
      randittoGamesPlayed: true,
      createdAt: true,
      region: true,
      wiredConnection: true,
      mainCharacter: true,
      secondaryCharacters: true,
      zenMode: true,
      startggSlug: true,
      startggPlayerId: true,
      startggGamerTag: true,
      twitchUsername: true,
      twitchDisplayName: true,
      twitchProfileImageUrl: true,
      youtubeUserId: true,
      youtubeChannelTitle: true,
      youtubeProfileImageUrl: true,
      noShowCount: true,
      cancelCount: true,
      status: true,
      suspendedUntil: true,
      lastKnownIp: true, // blanked below for a non-mod viewer
      lastGeoCountry: true, // blanked below for a non-mod viewer, same as lastKnownIp
      lastGeoRegion: true, // blanked below for a non-mod viewer, same as lastKnownIp
      _count: { select: { connectionReportsReceived: true } },
    },
  });
  if (!player) return player;

  // A deleted account keeps its Discord name on the row for internal
  // reference (see deleteMyAccount), but must never show it publicly. Newer
  // deletions set hideDiscordUsername, but rows deleted before that column
  // existed — and Discord-side deletions, which can't set it — don't, so
  // blank it here rather than trusting the stored flag. A mod/admin viewer
  // still gets it: repeat rule-breakers deleting and recreating accounts to
  // dodge a ban is exactly the pattern this needs to stay visible for.
  const discordUsername =
    isDeletedAccountUsername(player.username) && !viewerIsModerator ? null : player.discordUsername;

  // Without this, a suspension that's already expired keeps showing as
  // "suspended" on the profile (and to the mod tools below it) until the
  // suspended player themselves happens to hit requireActiveUser — which
  // never happens if they only play ranked. Lift it here too so the status
  // mods see is always current.
  const status = await liftExpiredSuspension(userId, player);
  return {
    ...player,
    discordUsername,
    // Gated here rather than only where it renders. The profile page shows it
    // inside a mod-only block today and the components around it pick scalar
    // props, so nothing leaked — but that left a column no visitor may see
    // riding on an object handed to every one of them, one `player={player}`
    // into a client component away from being published in the RSC payload.
    // Same treatment discordUsername above already gets.
    lastKnownIp: viewerIsModerator ? player.lastKnownIp : null,
    lastGeoCountry: viewerIsModerator ? player.lastGeoCountry : null,
    lastGeoRegion: viewerIsModerator ? player.lastGeoRegion : null,
    status,
    isSupporter: isEffectiveSupporter(player),
    isGoldSupporter: isEffectiveGoldSupporter(player),
  };
}

// Lightweight existence check for the profile page's "currently playing"
// badge — deliberately not reusing getUnresolvedMatchForUser (matches.ts),
// which pulls the full match (players, room code, etc.) for actually
// driving the live-match UI; this only ever needs a yes/no. REPORTED is
// legacy (nothing writes it anymore) but old rows can still carry it, same
// as everywhere else that checks match status.
export async function isCurrentlyInMatch(userId: string) {
  const match = await prisma.ratingMatch.findFirst({
    where: {
      OR: [{ player1Id: userId }, { player2Id: userId }],
      status: { in: [MatchStatus.PENDING_REPORT, MatchStatus.REPORTED] },
    },
    select: { id: true },
  });
  return match !== null;
}

// Full active-match snapshot for the profile page's "currently in a match"
// card (opponent + games). Deliberately a pure read — no autoResolveStale*
// side effects like getMatchGames in the lobby — since profile pages get
// viewed by people who aren't in the session, so they shouldn't advance the
// match. Same PENDING_REPORT/REPORTED filter as isCurrentlyInMatch.
export async function getCurrentMatchForUser(userId: string) {
  return prisma.ratingMatch.findFirst({
    where: {
      OR: [{ player1Id: userId }, { player2Id: userId }],
      status: { in: [MatchStatus.PENDING_REPORT, MatchStatus.REPORTED] },
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      player1Id: true,
      player2Id: true,
      mode: true,
      player1: {
        select: {
          id: true,
          username: true,
          avatarUrl: true,
          rating: true,
          gamesPlayed: true,
          randittoRating: true,
          randittoGamesPlayed: true,
        },
      },
      player2: {
        select: {
          id: true,
          username: true,
          avatarUrl: true,
          rating: true,
          gamesPlayed: true,
          randittoRating: true,
          randittoGamesPlayed: true,
        },
      },
      games: {
        orderBy: { gameNumber: "asc" },
        select: {
          gameNumber: true,
          actorAId: true,
          actorBId: true,
          actorACharacter: true,
          actorBCharacter: true,
          winnerId: true,
          reportedWinnerId: true,
          secondReportWinnerId: true,
        },
      },
    },
  });
}

// Optional narrowing for the profile's Match History tab. `seasonId` scopes to
// one season (null/undefined = every season); `playedCharacter` and
// `againstCharacter` match a set if the player ever used / ever faced that
// fighter in ANY of its games, so a counterpick-heavy set still surfaces under
// either pick rather than only its opener.
export interface MatchHistoryFilters {
  seasonId?: string | null;
  playedCharacter?: string | null;
  againstCharacter?: string | null;
}

function matchHistoryWhere(userId: string, filters: MatchHistoryFilters = {}): Prisma.RatingMatchWhereInput {
  const { seasonId, playedCharacter, againstCharacter } = filters;
  // Each character filter is an independent "at least one game in this set"
  // condition, ANDed on top of the player-membership OR below — so combining
  // "played Fox" with "against Falco" means a set with both, not either.
  const and: Prisma.RatingMatchWhereInput[] = [];
  if (playedCharacter) {
    and.push({
      games: {
        some: {
          OR: [
            { actorAId: userId, actorACharacter: playedCharacter },
            { actorBId: userId, actorBCharacter: playedCharacter },
          ],
        },
      },
    });
  }
  if (againstCharacter) {
    and.push({
      games: {
        some: {
          OR: [
            { actorAId: userId, actorBCharacter: againstCharacter },
            { actorBId: userId, actorACharacter: againstCharacter },
          ],
        },
      },
    });
  }
  return {
    status: MatchStatus.CONFIRMED,
    OR: [{ player1Id: userId }, { player2Id: userId }],
    ...(seasonId ? { seasonId } : {}),
    ...(and.length > 0 ? { AND: and } : {}),
  };
}

// Paired with getPlayerMatchHistory below for pagination — same where
// clause (every confirmed match involving this player, practice included),
// kept as a separate query rather than folded into that function's return
// shape so the many callers that just want a plain array (lobby's streak
// badge, the stream overlay's recent-matches panel) don't all need to
// change to destructure a {entries, totalCount} object just because the
// player profile page's Match History tab needs a page count. Must be given
// the same filters as the history query it pages, or the count and the rows
// disagree.
export async function getPlayerMatchCount(userId: string, filters: MatchHistoryFilters = {}) {
  return prisma.ratingMatch.count({ where: matchHistoryWhere(userId, filters) });
}

// One game within a history entry — the per-game detail behind the profile
// page's match-details modal. Games with no decided winner (disputed or
// admin-reset) are included with won: null so the modal reflects the full
// set, but they're ignored by the score/characters summary above.
export interface MatchHistoryGame {
  gameNumber: number;
  /** The querying player's character this game, if one was locked in. */
  character: string | null;
  /** The Mii moveset code for the querying player's character, when applicable. */
  moveset: string | null;
  /** The opponent's character this game, if one was locked in. */
  opponentCharacter: string | null;
  /** The Mii moveset code for the opponent's character, when applicable. */
  opponentMoveset: string | null;
  /** The stage the game was played on, once picked. */
  stage: string | null;
  /** Whether the querying player won. null = no decided winner. */
  won: boolean | null;
}

/** A distinct character this player used in a set, with its Mii code if any. */
export interface MatchHistoryCharacter {
  character: string;
  moveset: string | null;
}

export interface MatchHistoryEntryData {
  id: string;
  opponent: { id: string; username: string };
  won: boolean;
  mode: MatchMode;
  isPracticing: boolean;
  ratingBefore: number | null;
  ratingAfter: number | null;
  delta: number;
  confirmedAt: Date | null;
  /**
   * Whether this match's rating numbers may be shown. Decided per match by the
   * caller from getHiddenRatingMatchIds — the player's opening sets of the
   * active season stay hidden, while earlier seasons and later matches don't.
   * Left undefined by callers that never render the trail.
   */
  ratingRevealed?: boolean;
  score: { wins: number; losses: number };
  characters: MatchHistoryCharacter[];
  opponentCharacters: MatchHistoryCharacter[];
  games: MatchHistoryGame[];
  /**
   * Streams captured for this set, if any. Empty by default — it's only
   * populated by attachMatchStreams (see lib/match-streams.ts), which the
   * profile's history callers run and the lobby's streak badge / stream
   * overlay don't. Entries here mark the set as streamed; `vodId` is null
   * until a covering past broadcast has been resolved.
   */
  streams: MatchStreamSummary[];
}

/** One captured stream of a set, reduced to what the replay UI needs. */
export interface MatchStreamSummary {
  /** Ladder user id of the streamer — the viewed player or their opponent. */
  userId: string;
  /** Which platform the capture came from. */
  platform: StreamPlatform;
  /** Lowercase Twitch login or YouTube channel id, for labels. */
  platformLogin: string;
  /** Resolved VOD id, or null while no covering past broadcast is known. */
  vodId: string | null;
  /** Seconds into the VOD where the set starts. */
  vodOffsetSeconds: number | null;
}

export async function getPlayerMatchHistory(
  userId: string,
  { limit = 20, skip = 0, ...filters }: { limit?: number; skip?: number } & MatchHistoryFilters = {},
): Promise<MatchHistoryEntryData[]> {
  const matches = await prisma.ratingMatch.findMany({
    where: matchHistoryWhere(userId, filters),
    orderBy: { confirmedAt: "desc" },
    take: limit,
    skip,
    include: {
      player1: { select: { id: true, username: true } },
      player2: { select: { id: true, username: true } },
    },
  });

  // Batched rather than per-match, since this list can be up to `limit`
  // long. Every game is fetched — decided ones drive the score/characters
  // summary, and the rest still appear (as undecided) in the per-game
  // details the modal shows.
  const games = await prisma.matchGame.findMany({
    where: { matchId: { in: matches.map((m) => m.id) } },
    orderBy: { gameNumber: "asc" },
    select: {
      matchId: true,
      gameNumber: true,
      actorAId: true,
      actorACharacter: true,
      actorAMoveset: true,
      actorBId: true,
      actorBCharacter: true,
      actorBMoveset: true,
      finalStage: true,
      winnerId: true,
    },
  });
  const gamesByMatch = new Map<string, typeof games>();
  for (const g of games) {
    const list = gamesByMatch.get(g.matchId);
    if (list) list.push(g);
    else gamesByMatch.set(g.matchId, [g]);
  }

  return matches.map((match) => {
    const isPlayer1 = match.player1Id === userId;
    const opponent = isPlayer1 ? match.player2 : match.player1;
    const ratingBefore = isPlayer1 ? match.player1RatingBefore : match.player2RatingBefore;
    const ratingAfter = isPlayer1 ? match.player1RatingAfter : match.player2RatingAfter;
    const won = match.reportedWinnerId === userId;
    // Shown in the list so a practice win/loss reads as what it is instead
    // of silently vanishing or blending into the real record — the
    // ratingBefore/After above are still real numbers (practiceRating's,
    // not rating's, when this is true), just not ones that ever touched
    // this player's actual rating. Callers must exclude isPracticing
    // entries from any win/loss tally or streak themselves; this function
    // no longer does it for them (see notPracticingFor's callers elsewhere
    // in this file for the "never touches your main profile" filter).
    const isPracticing = isPlayer1 ? match.player1IsPracticing : match.player2IsPracticing;

    const matchGames = gamesByMatch.get(match.id) ?? [];
    let gamesWon = 0;
    let gamesLost = 0;
    const characters: MatchHistoryCharacter[] = [];
    const opponentCharacters: MatchHistoryCharacter[] = [];
    const games: MatchHistoryGame[] = [];
    for (const g of matchGames) {
      const character = g.actorAId === userId ? g.actorACharacter : g.actorBCharacter;
      const moveset = g.actorAId === userId ? g.actorAMoveset : g.actorBMoveset;
      const opponentCharacter = g.actorAId === userId ? g.actorBCharacter : g.actorACharacter;
      const opponentMoveset = g.actorAId === userId ? g.actorBMoveset : g.actorAMoveset;
      // Games with no decided winner (disputed/void) don't count toward the
      // score or the aggregated character list — same rule the score test
      // enforces — but they're still listed in the per-game details so a
      // closed-out set's modal shows the full picture.
      if (g.winnerId !== null) {
        if (g.winnerId === userId) gamesWon++;
        else gamesLost++;
        if (character && !characters.some((pick) => pick.character === character && pick.moveset === moveset)) {
          characters.push({ character, moveset });
        }
        if (
          opponentCharacter &&
          !opponentCharacters.some((pick) => pick.character === opponentCharacter && pick.moveset === opponentMoveset)
        ) {
          opponentCharacters.push({ character: opponentCharacter, moveset: opponentMoveset });
        }
      }
      games.push({
        gameNumber: g.gameNumber,
        character,
        moveset,
        opponentCharacter,
        opponentMoveset,
        stage: g.finalStage,
        won: g.winnerId === null ? null : g.winnerId === userId,
      });
    }

    return {
      id: match.id,
      opponent,
      won,
      mode: match.mode,
      isPracticing,
      ratingBefore,
      ratingAfter,
      // Derived from the rounded before/after rather than the raw floats, so
      // the displayed trail always adds up (e.g. 1500 → 1513 shows +13, not
      // the +12 that rounding the float difference could produce).
      delta: formatRating(ratingAfter ?? 0) - formatRating(ratingBefore ?? 0),
      confirmedAt: match.confirmedAt,
      score: { wins: gamesWon, losses: gamesLost },
      characters,
      opponentCharacters,
      games,
      // Empty by default — the profile's history callers fill this in via
      // attachMatchStreams. Every other caller gets a stream-free entry and
      // pays no extra query for it.
      streams: [],
    };
  });
}

// Returns the active season's most recent rating snapshots, raw — one per
// match, ascending. Scoped to the current season, matching the season card it
// sits under: a rating reset shouldn't leave the chart plotting last season's
// scale against this one. The client then condenses these into one point per
// *viewer-local* calendar day: the server doesn't know the viewer's timezone,
// and UTC day boundaries can merge matches that fall on different local days
// (e.g. 10pm and midnight in a timezone behind UTC).
export async function getRatingChartPoints(userId: string, limit = 50, hiddenRatingMatchIds: readonly string[] = []) {
  const activeSeason = await getActiveSeason();
  if (!activeSeason) return [];

  const rows = await prisma.ratingHistory.findMany({
    where: {
      userId,
      // RatingHistory has no seasonId, so scope through the match each entry
      // belongs to — same approach as getSeasonStats' peak.
      match: { seasonId: activeSeason.id },
      // The season's provisional window is filtered out by the caller (see
      // getHiddenRatingMatchIds).
      ...(hiddenRatingMatchIds.length > 0 ? { matchId: { notIn: [...hiddenRatingMatchIds] } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { ratingAfter: true, createdAt: true },
  });
  return rows.reverse().map((r) => ({ date: r.createdAt, rating: r.ratingAfter }));
}

// Current streak: how many of the most recent confirmed matches in a row
// share the same result. Positive = win streak, negative = loss streak.
// Practice matches are invisible here too — skipped rather than counted or
// treated as breaking the streak, since they say nothing about competitive
// performance either way.
export function currentStreak(history: { won: boolean; isPracticing?: boolean }[]) {
  const real = history.filter((m) => !m.isPracticing);
  if (real.length === 0) return 0;
  const leadingResult = real[0].won;
  let count = 0;
  for (const m of real) {
    if (m.won !== leadingResult) break;
    count++;
  }
  return leadingResult ? count : -count;
}

// Same semantics as currentStreak, but computed in the database so a long
// run isn't silently truncated by whichever `limit` a caller passed to
// getPlayerMatchHistory (the profile page's default 20 used to cap the
// streak badge at 20). Peeks backwards through history in batches until
// the streak breaks or the player's whole history is exhausted, so an
// undefeated player reports their true, possibly unbounded streak.
export async function getCurrentStreak(userId: string) {
  const BATCH_SIZE = 50;
  let leadingResult: boolean | null = null;
  let count = 0;
  let skip = 0;
  while (true) {
    const matches = await prisma.ratingMatch.findMany({
      where: matchHistoryWhere(userId),
      orderBy: { confirmedAt: "desc" },
      take: BATCH_SIZE,
      skip,
      select: {
        player1Id: true,
        player2Id: true,
        player1IsPracticing: true,
        player2IsPracticing: true,
        reportedWinnerId: true,
      },
    });
    if (matches.length === 0) break;
    for (const m of matches) {
      const isPracticing = m.player1Id === userId ? m.player1IsPracticing : m.player2IsPracticing;
      if (isPracticing) continue;
      const won = m.reportedWinnerId === userId;
      if (leadingResult === null) {
        leadingResult = won;
        count = 1;
      } else if (won !== leadingResult) {
        return leadingResult ? count : -count;
      } else {
        count++;
      }
    }
    if (matches.length < BATCH_SIZE) break;
    skip += BATCH_SIZE;
  }
  if (leadingResult === null) return 0;
  return leadingResult ? count : -count;
}

// A match where this player's own side queued isPracticing doesn't count
// toward their real win/loss record or character usage — same "never
// touches your main profile" promise the separate practiceRating makes for
// the rating number itself. Matches the two ways of being in a match
// (player1 or player2), checking only the querying side's own flag.
function notPracticingFor(userId: string) {
  return [
    { player1Id: userId, player1IsPracticing: false },
    { player2Id: userId, player2IsPracticing: false },
  ];
}

// Today's win/loss record — used by the stream overlay so viewers see
// how the player is doing for that session, not their career totals.
export async function getDailyStats(userId: string) {
  const todayStart = startOfDayInTimeZone(new Date());

  const [wins, losses] = await Promise.all([
    prisma.ratingMatch.count({
      where: {
        status: MatchStatus.CONFIRMED,
        reportedWinnerId: userId,
        confirmedAt: { gte: todayStart },
        OR: notPracticingFor(userId),
      },
    }),
    prisma.ratingMatch.count({
      where: {
        status: MatchStatus.CONFIRMED,
        confirmedAt: { gte: todayStart },
        OR: notPracticingFor(userId),
        NOT: { reportedWinnerId: userId },
      },
    }),
  ]);

  return { totalWins: wins, totalLosses: losses };
}

// Deliberately NOT reset by endActiveSeasonAndStartNext — only rating and
// gamesPlayed reset there. These read from history that survives everywhere,
// so a player has something that keeps growing across season resets.
export async function getCareerStats(userId: string, hiddenRatingMatchIds: readonly string[] = []) {
  const [wins, losses, peakRating, seasons, tournaments, resultsInOrder] = await Promise.all([
    prisma.ratingMatch.count({
      where: { status: MatchStatus.CONFIRMED, reportedWinnerId: userId, OR: notPracticingFor(userId) },
    }),
    prisma.ratingMatch.count({
      where: {
        status: MatchStatus.CONFIRMED,
        OR: notPracticingFor(userId),
        NOT: { reportedWinnerId: userId },
      },
    }),
    // Lifetime peak, but the active season's provisional window is excluded by
    // the caller (getHiddenRatingMatchIds) — those early swings aren't public,
    // while a peak earned in an earlier season stays visible.
    prisma.ratingHistory.aggregate({
      where: {
        userId,
        ...(hiddenRatingMatchIds.length > 0 ? { matchId: { notIn: [...hiddenRatingMatchIds] } } : {}),
      },
      _max: { ratingAfter: true },
    }),
    prisma.ratingMatch.findMany({
      where: {
        status: MatchStatus.CONFIRMED,
        OR: [{ player1Id: userId }, { player2Id: userId }],
        seasonId: { not: null },
      },
      select: { seasonId: true },
      distinct: ["seasonId"],
    }),
    prisma.tournamentEntry.count({ where: { userId } }),
    // Full history, oldest first, purely to walk it once for the longest
    // win streak ever hit — unlike currentStreak (rank-tier.ts/players.ts
    // history helper), which only looks at the most recent N matches and
    // resets across seasons in spirit, this is a lifetime best and needs
    // every confirmed match in order.
    prisma.ratingMatch.findMany({
      where: { status: MatchStatus.CONFIRMED, reportedWinnerId: { not: null }, OR: notPracticingFor(userId) },
      orderBy: { confirmedAt: "asc" },
      select: { reportedWinnerId: true },
    }),
  ]);

  let bestWinStreak = 0;
  let running = 0;
  for (const m of resultsInOrder) {
    if (m.reportedWinnerId === userId) {
      running++;
      bestWinStreak = Math.max(bestWinStreak, running);
    } else {
      running = 0;
    }
  }

  return {
    totalWins: wins,
    totalLosses: losses,
    peakRating: peakRating._max.ratingAfter,
    seasonsPlayed: seasons.length,
    tournamentsEntered: tournaments,
    bestWinStreak,
  };
}

// The active season's record/sets-played/peak/streak for the season card on
// the profile — same shape as getCareerStats but scoped to the current
// season's matches, so these reset along with rating/gamesPlayed at season
// rollover. Returns null if no season is active (nothing to scope the stats to).
export async function getSeasonStats(userId: string, hiddenRatingMatchIds: readonly string[] = []) {
  const activeSeason = await getActiveSeason();
  if (!activeSeason) return null;

  const [wins, losses, peakRating, resultsInOrder] = await Promise.all([
    prisma.ratingMatch.count({
      where: {
        status: MatchStatus.CONFIRMED,
        seasonId: activeSeason.id,
        reportedWinnerId: userId,
        OR: notPracticingFor(userId),
      },
    }),
    prisma.ratingMatch.count({
      where: {
        status: MatchStatus.CONFIRMED,
        seasonId: activeSeason.id,
        OR: notPracticingFor(userId),
        NOT: { reportedWinnerId: userId },
      },
    }),
    // Highest rating reached this season — RatingHistory has no seasonId, so
    // scope it through the match the entry belongs to. A player with no
    // matches yet this season has no rows, hence the null/"—" fallback. The
    // provisional window is excluded by the caller so the season peak can't
    // surface an early, not-yet-public number.
    prisma.ratingHistory.aggregate({
      where: {
        userId,
        match: { seasonId: activeSeason.id },
        ...(hiddenRatingMatchIds.length > 0 ? { matchId: { notIn: [...hiddenRatingMatchIds] } } : {}),
      },
      _max: { ratingAfter: true },
    }),
    prisma.ratingMatch.findMany({
      where: {
        status: MatchStatus.CONFIRMED,
        seasonId: activeSeason.id,
        reportedWinnerId: { not: null },
        OR: notPracticingFor(userId),
      },
      orderBy: { confirmedAt: "asc" },
      select: { reportedWinnerId: true },
    }),
  ]);

  let bestWinStreak = 0;
  let running = 0;
  for (const m of resultsInOrder) {
    if (m.reportedWinnerId === userId) {
      running++;
      bestWinStreak = Math.max(bestWinStreak, running);
    } else {
      running = 0;
    }
  }

  return {
    seasonName: activeSeason.name,
    totalWins: wins,
    totalLosses: losses,
    setsPlayed: wins + losses,
    peakRating: peakRating._max.ratingAfter,
    bestWinStreak,
  };
}

// Top opponents by games played against them, with the head-to-head record.
export async function getTopRivals(userId: string, limit = 3) {
  const matches = await prisma.ratingMatch.findMany({
    where: { status: MatchStatus.CONFIRMED, OR: notPracticingFor(userId) },
    select: { player1Id: true, player2Id: true, reportedWinnerId: true },
  });

  const record = new Map<string, { wins: number; losses: number }>();
  for (const m of matches) {
    const opponentId = m.player1Id === userId ? m.player2Id : m.player1Id;
    const entry = record.get(opponentId) ?? { wins: 0, losses: 0 };
    if (m.reportedWinnerId === userId) entry.wins++;
    else entry.losses++;
    record.set(opponentId, entry);
  }

  const topIds = [...record.entries()].sort(([, a], [, b]) => b.wins + b.losses - (a.wins + a.losses)).slice(0, limit);
  if (topIds.length === 0) return [];

  const opponents = await prisma.user.findMany({
    where: { id: { in: topIds.map(([id]) => id) } },
    select: { id: true, username: true },
  });
  const usernameById = new Map(opponents.map((o) => [o.id, o.username]));

  return topIds.map(([id, rec]) => ({
    opponentId: id,
    username: usernameById.get(id) ?? "Unknown",
    ...rec,
  }));
}

export interface HeadToHead {
  wins: number;
  losses: number;
}

// The viewer's own record against one specific opponent — narrower than
// getTopRivals above (which ranks all of the profile owner's opponents),
// for the "your record vs this person" line shown to a signed-in viewer on
// someone else's profile. Only the viewer's own practicing flag is checked,
// same convention as notPracticingFor's other callers.
export async function getHeadToHead(viewerId: string, opponentId: string): Promise<HeadToHead | null> {
  const matches = await prisma.ratingMatch.findMany({
    where: {
      status: MatchStatus.CONFIRMED,
      AND: [
        { OR: notPracticingFor(viewerId) },
        {
          OR: [
            { player1Id: viewerId, player2Id: opponentId },
            { player1Id: opponentId, player2Id: viewerId },
          ],
        },
      ],
    },
    select: { reportedWinnerId: true },
  });
  if (matches.length === 0) return null;

  const wins = matches.filter((m) => m.reportedWinnerId === viewerId).length;
  return { wins, losses: matches.length - wins };
}

export interface CharacterUsage {
  character: string;
  games: number;
  wins: number;
  losses: number;
  winRate: number; // 0-100, rounded
  usagePercent: number; // 0-100, rounded, share of this player's qualifying games
}

// Per-character breakdown for the profile page's "Character Usage" card —
// also the source of truth recomputeCharacterUsage (character-stats.ts)
// derives mainCharacter/secondaryCharacters from. Only counts games from
// confirmed matches with a recorded winner — same filter tallySetWins in
// match-games.ts uses to skip disputed/void games. Ordered by games played
// (usage) descending, ties broken alphabetically. Accepts a transaction
// client so a recompute right after a match's own confirmation (still
// in-flight in the same tx) sees that match's games too.
export async function getCharacterUsage(
  userId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<CharacterUsage[]> {
  // Counted in SQL rather than by reading the rows. This is the lobby's
  // hottest query — /lobby calls getTopCharacters twice per render, once for
  // each player, and every render is a 5-second poll — and it used to pull
  // every game the player had ever played to work out their top three
  // characters. elfy's account alone is 2,889 rows, so two of those per
  // render is most of a megabyte leaving Postgres for thirty bytes of answer.
  // Measured 2026-11-04: Neon moved 109 GB in three days against a 500 GB
  // monthly allowance, which this was the bulk of.
  //
  // Raw because the character depends on which seat the player sat in, and
  // Prisma's groupBy cannot group on a CASE. Same filters as before:
  // confirmed sets only, this player's own side not practising, games with a
  // winner. Runs on the transaction client when recomputeCharacterUsage
  // passes one, so a just-confirmed match is still counted.
  const rows = await client.$queryRaw<{ character: string | null; games: bigint; wins: bigint }[]>`
    SELECT
      CASE WHEN g."actorAId" = ${userId} THEN g."actorACharacter" ELSE g."actorBCharacter" END AS character,
      count(*) AS games,
      count(*) FILTER (WHERE g."winnerId" = ${userId}) AS wins
    FROM "MatchGame" g
    JOIN "RatingMatch" m ON m.id = g."matchId"
    WHERE g."winnerId" IS NOT NULL
      AND m.status = 'CONFIRMED'::"MatchStatus"
      AND (
        (m."player1Id" = ${userId} AND m."player1IsPracticing" = false)
        OR (m."player2Id" = ${userId} AND m."player2IsPracticing" = false)
      )
      AND (g."actorAId" = ${userId} OR g."actorBId" = ${userId})
    GROUP BY 1
  `;

  const stats = new Map<string, { games: number; wins: number }>();
  for (const r of rows) {
    if (!r.character) continue;
    stats.set(r.character, { games: Number(r.games), wins: Number(r.wins) });
  }

  const totalGames = [...stats.values()].reduce((sum, s) => sum + s.games, 0);

  return [...stats.entries()]
    .sort(([nameA, a], [nameB, b]) => b.games - a.games || nameA.localeCompare(nameB))
    .map(([character, { games, wins }]) => ({
      character,
      games,
      wins,
      losses: games - wins,
      winRate: Math.round((wins / games) * 100),
      usagePercent: Math.round((games / totalGames) * 100),
    }));
}

// For the lobby's "who am I about to play" scouting line.
export async function getTopCharacters(userId: string, limit = 3) {
  const usage = await getCharacterUsage(userId);
  return usage.slice(0, limit).map((u) => u.character);
}
