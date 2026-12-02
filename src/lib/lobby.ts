import { after } from "next/server";
import { asLang, type Lang } from "@/lib/lang";
import { prisma, TX_OPTIONS, withTransientRetry } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import {
  ChallengeRequestStatus,
  LobbyEntryStatus,
  MatchMode,
  MatchStatus,
  PairingMethod,
  UserStatus,
} from "@/generated/prisma/enums";
import { getLatestMatchForUser, getRoomHostId, getUnresolvedMatchForUser } from "@/lib/matches";
import { regionReachAllows, regionReachFilter } from "@/lib/regions";
import { blockPairKey, getAllBlockedPairKeys, getBlockedEitherWayIds } from "@/lib/blocks";
import { queueGames, queueRating } from "@/lib/rating-track";
import { MAX_REMATCH_COOLDOWN_HOURS, rematchCooldownAllows } from "@/lib/rematch-cooldown";
import { MATCH_TTL_MS, getMatchGames } from "@/lib/match-games";
import { notifyMatchFoundToUsers, notifyQueueOpportunitySubscribers } from "@/lib/push-server";
import {
  ratingGapAllows,
  effectiveMaxRatingGap,
  effectiveMaxMatchDistanceKm,
  wiredRequirementAllows,
} from "@/lib/match-compat";
import { sendDiscordDM } from "@/lib/discord-bot";
import { siteOrigin } from "@/lib/site-url";
import { isNotificationEnabled } from "@/lib/notifications";
import { DEFAULT_LANG, DISTANCE_MATCHMAKING } from "@/lib/site";
import { LocalizedError } from "@/lib/localized-error";
import { getActiveSeason } from "@/lib/seasons";

// isPracticing lives on the join (RatingLobbyEntry), not the user, since
// it's a per-session choice — avoidPracticeOpponents is the user-level
// setting it's checked against. Symmetric: either side's practice status
// can be blocked by the other's opt-out.
function practiceMatchAllowed(
  a: { isPracticing: boolean; avoidPracticeOpponents: boolean },
  b: { isPracticing: boolean; avoidPracticeOpponents: boolean },
) {
  return (!a.isPracticing || !b.avoidPracticeOpponents) && (!b.isPracticing || !a.avoidPracticeOpponents);
}

// The band one queue entry's own settings allow, judged on the track that entry
// is playing for — a practising side is matched as its practice self, including
// the provisional cap, which is about how settled that number is (see
// queueRating/queueGames in lib/rating-track.ts).
function entryGap(
  user: {
    maxRatingGap: number | null;
    widenFiltersWhileWaiting: boolean;
    gamesPlayed: number;
    practiceGamesPlayed: number;
    randittoGamesPlayed: number;
  },
  entry: { mode: MatchMode; isPracticing: boolean },
  waitedMs = 0,
) {
  return effectiveMaxRatingGap(
    {
      maxRatingGap: user.maxRatingGap,
      gamesPlayed: queueGames(user, entry.mode, entry.isPracticing),
      widenFiltersWhileWaiting: user.widenFiltersWhileWaiting,
    },
    waitedMs,
  );
}

// One query covers every candidate's cooldown check for this join attempt:
// every match `userId` played within the longest possible cooldown window,
// collapsed to each opponent's most recent one (results are already newest
// first, so the first hit per opponent wins).
async function getRecentOpponentTimestamps(userId: string) {
  const since = new Date(Date.now() - MAX_REMATCH_COOLDOWN_HOURS * 60 * 60 * 1000);
  const matches = await prisma.ratingMatch.findMany({
    where: {
      OR: [{ player1Id: userId }, { player2Id: userId }],
      createdAt: { gte: since },
    },
    select: { player1Id: true, player2Id: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });
  const timestamps = new Map<string, Date>();
  for (const m of matches) {
    const opponentId = m.player1Id === userId ? m.player2Id : m.player1Id;
    if (!timestamps.has(opponentId)) timestamps.set(opponentId, m.createdAt);
  }
  return timestamps;
}

// Same idea as getRecentOpponentTimestamps, but for the whole waiting queue
// at once (sweepLobbyPairing checks many pairs, not just one user's).
async function getRecentMatchPairTimestamps() {
  const since = new Date(Date.now() - MAX_REMATCH_COOLDOWN_HOURS * 60 * 60 * 1000);
  const matches = await prisma.ratingMatch.findMany({
    where: { createdAt: { gte: since } },
    select: { player1Id: true, player2Id: true, createdAt: true },
  });
  const timestamps = new Map<string, Date>();
  for (const m of matches) {
    const key = blockPairKey(m.player1Id, m.player2Id);
    const existing = timestamps.get(key);
    if (!existing || m.createdAt > existing) timestamps.set(key, m.createdAt);
  }
  return timestamps;
}

// How long a WAITING entry keeps its queue spot without any sign the player
// is still around. Deliberately NOT a hard cap on one queue session: while
// someone is present, touchWaitingLobbyEntry (called from the lobby page, the
// site-wide queue banner, and the public lobby API's GET — all re-rendered by
// a ~5s client poll) keeps pushing expiresAt a full window ahead, so an
// attentive player waits as long as it takes. The entry only lapses once those
// polls stop — tab closed, or navigated away and left hidden — which is what
// stops a genuinely abandoned entry from lingering as "waiting" (and from
// being paired against at a match's start).
export const LOBBY_ENTRY_TTL_MS = 10 * 60 * 1000;

// Off-season switch: while it holds, nobody can join the queue and no new match
// is created — not from a join, the poll retry, the cron sweep, or a rematch.
// Matches already in progress still finish and report normally.
//
// Keyed on the season rather than on a flag of its own: the ladder is between
// seasons exactly while the active season is past its announced end and the
// rollover has not landed yet, so play resumes by itself the moment it does
// (see endActiveSeasonIfDue) and the queue can never open on the finished
// season's ratings. The QUEUE_CLOSED environment variable this replaces took a
// redeploy to clear, which is why Season 1's rollover sat unfired for five days
// behind a queue nobody had a deadline to reopen.
//
// A season with no scheduledEndAt is never off-season — it runs until someone
// ends it from the admin Seasons page.
//
// QUEUE_HOLD=1 on the deployment closes the queue regardless of the season,
// which is the maintenance lever the old variable doubled as. Deliberately not
// the QUEUE_CLOSED name: that one is still set on production from the Season 1
// off-season, so reading it here would hold the queue shut straight past the
// restart. Nothing reads QUEUE_CLOSED any more; it can be deleted at leisure.
export async function isQueueClosed(now = new Date()) {
  if (process.env.QUEUE_HOLD === "1") return true;
  const season = await getActiveSeason();
  return !!season?.scheduledEndAt && season.scheduledEndAt <= now;
}

export const QUEUE_CLOSED_MESSAGE = {
  en: "The season has ended and the queue is closed until the next one starts.",
  es: "La temporada terminó y la cola está cerrada hasta que empiece la siguiente.",
};

async function assertQueueOpen() {
  if (await isQueueClosed()) throw new LocalizedError(QUEUE_CLOSED_MESSAGE);
}

export const ROOM_CODE_PATTERN = /^[A-Z0-9]{5}$/;

// If exactly one side of a pairing already had a room set up before
// queueing, they become host and their code is written straight to the
// match — no "waiting for host" step needed. When both sides brought one,
// the player who joined the queue last keeps theirs; the other side joins
// that room instead of hosting. Only when neither set one do we defer to
// the usual (hash-based) host assignment, returning null for the caller to
// leave roomCode/roomCodeSetById unset.
function resolvePrefilledRoom(
  a: { userId: string; existingRoomCode: string | null; joinedAt: Date },
  b: { userId: string; existingRoomCode: string | null; joinedAt: Date },
): { roomCode: string; roomCodeSetById: string } | null {
  if (a.existingRoomCode && !b.existingRoomCode) {
    return { roomCode: a.existingRoomCode, roomCodeSetById: a.userId };
  }
  if (b.existingRoomCode && !a.existingRoomCode) {
    return { roomCode: b.existingRoomCode, roomCodeSetById: b.userId };
  }
  // Both sides brought a ready room — the last to join hosts with their own
  // code. Equal joinedAt (same-millisecond joins) deterministically falls to a.
  if (a.existingRoomCode && b.existingRoomCode) {
    return b.joinedAt > a.joinedAt
      ? { roomCode: b.existingRoomCode, roomCodeSetById: b.userId }
      : { roomCode: a.existingRoomCode, roomCodeSetById: a.userId };
  }
  return null;
}

export type ActiveLobbyEntry = Awaited<ReturnType<typeof getActiveLobbyEntry>>;

// For the lobby page's live "who's around right now" readout. Waiting is a
// direct RatingLobbyEntry count; in-match goes through RatingMatch.status
// instead of RatingLobbyEntry.status, since PAIRED rows never get cleaned
// up after a match resolves and would overcount actual activity.
/**
 * Who is queueing and playing right now, split by mode.
 *
 * Split because the two are separate queues: a randitto player waiting sees
 * no help in a number that is mostly the standard queue, and someone deciding
 * whether randitto is worth trying needs to know whether anyone is in it. A
 * combined figure answers neither question — it reads as "plenty of people
 * around" right up until you queue and nobody is in yours.
 */
export async function getLobbyActivityStats() {
  const liveStatuses = { in: [MatchStatus.PENDING_REPORT, MatchStatus.REPORTED] };
  const [waiting, randittoWaiting, inMatch, randittoInMatch] = await Promise.all([
    prisma.ratingLobbyEntry.count({
      where: { status: LobbyEntryStatus.WAITING, expiresAt: { gt: new Date() }, mode: MatchMode.STANDARD },
    }),
    prisma.ratingLobbyEntry.count({
      where: { status: LobbyEntryStatus.WAITING, expiresAt: { gt: new Date() }, mode: MatchMode.RANDITTO },
    }),
    prisma.ratingMatch.count({ where: { status: liveStatuses, mode: MatchMode.STANDARD } }),
    prisma.ratingMatch.count({ where: { status: liveStatuses, mode: MatchMode.RANDITTO } }),
  ]);
  return {
    waiting,
    inMatch: inMatch * 2,
    randittoWaiting,
    randittoInMatch: randittoInMatch * 2,
  };
}

export async function getActiveLobbyEntry(userId: string) {
  const entry = await prisma.ratingLobbyEntry.findFirst({
    where: {
      userId,
      // An expired WAITING row isn't a real queue spot: every pairing path
      // (attemptPairing's candidate query, retryPairForWaitingUser,
      // sweepLobbyPairing) already requires expiresAt > now, so reporting it as
      // "still waiting" here only ever showed the player a search that could
      // never succeed — while also blocking them from requeueing (see
      // joinLobbyAndTryPair). PAIRED entries aren't subject to the WAITING TTL;
      // they're bounded by the match itself (MATCH_TTL_MS).
      OR: [{ status: LobbyEntryStatus.PAIRED }, { status: LobbyEntryStatus.WAITING, expiresAt: { gt: new Date() } }],
    },
    orderBy: { joinedAt: "desc" },
  });
  if (!entry) return null;
  if (entry.status !== LobbyEntryStatus.PAIRED) return { ...entry, match: null };

  // matchId lives on only one side of the pair (it's unique per RatingLobbyEntry),
  // so the paired-but-not-owning side looks its match up by player instead.
  // Prefer an actually-unresolved match over "whatever's newest" — a user
  // can have a genuinely stuck PENDING_REPORT match from earlier and a more
  // recently created (already CANCELLED/EXPIRED) one; showing the newer but
  // irrelevant one hid the real match still blocking them from requeuing,
  // since joinLobbyAndTryPair's own block check looks for exactly this.
  const match = (await getUnresolvedMatchForUser(userId)) ?? (await getLatestMatchForUser(userId));

  // A PAIRED entry with no resolvable match at all is orphaned data (e.g.
  // the match record got removed some other way) rather than a real
  // in-progress pairing — nothing in the UI can act on it, so treat it the
  // same as not being in the queue instead of rendering a dead end.
  if (!match) return null;

  // The in-session auto-forfeit resolvers (stale character pick, hanging
  // game report) are lazy — they only run on a getMatchGames call — and
  // they're what flips a live match to CONFIRMED mid-flight. Resolve before
  // reading the match back, or a match that just auto-resolved on this very
  // read still looks in-progress to the lobby: PairedView's ended-state
  // check would be skipped and the winner offered "start the next game" on
  // a set that's actually over (game 5's character-pick timeout showed
  // "Start Game 6 stage striking" instead of the confirmed result) until a
  // later poll happened to re-read the now-CONFIRMED row.
  if (
    match.status !== MatchStatus.CONFIRMED &&
    match.status !== MatchStatus.CANCELLED &&
    match.status !== MatchStatus.EXPIRED
  ) {
    await getMatchGames(match.id);
    const resolved = (await getUnresolvedMatchForUser(userId)) ?? (await getLatestMatchForUser(userId));
    if (!resolved) return null; // orphaned between the two reads — same as above
    return { ...entry, match: resolved };
  }

  return { ...entry, match };
}

// Shared by join-time pairing and the WAITING-poll retry below — both are
// "does a candidate exist for this already-created entry right now" checks,
// differing only in whether the entry was just created or already existed.
async function attemptPairing(params: {
  userId: string;
  myEntry: {
    id: string;
    userId: string;
    isPracticing: boolean;
    mode: MatchMode;
    existingRoomCode: string | null;
    joinedAt: Date;
  };
  myRegion: string | null;
  me: {
    rating: number;
    practiceRating: number;
    randittoRating: number;
    gamesPlayed: number;
    practiceGamesPlayed: number;
    randittoGamesPlayed: number;
    rematchCooldownHours: number | null;
    wiredConnection: boolean;
    requireWiredOpponent: boolean;
    avoidPracticeOpponents: boolean;
  };
  myReach: string[] | null;
  myEffectiveGap: number | null;
  blockedIds: string[];
  recentOpponents: Map<string, Date>;
}) {
  const { userId, myEntry, myRegion, me, myReach, myEffectiveGap, blockedIds, recentOpponents } = params;
  // My half of every rating comparison below — the number the queue I joined is
  // playing for, which for a practising entry is the practice rating.
  const myQueueRating = queueRating(me, myEntry.mode, myEntry.isPracticing);
  return withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      // Claim myEntry alone first, atomically, before even looking for a
      // candidate. retryPairForWaitingUser can run concurrently for the
      // same entry (multiple tabs, or overlapping 5s polls), and each
      // concurrent call reads its own snapshot of the candidate pool — two
      // calls could each find a *different* still-WAITING candidate and
      // both succeed, leaving this user double-booked into two live
      // matches at once (this happened in prod: a player paired against
      // two different opponents 1.1s apart). A single-row conditional
      // update is unambiguous — count 0 means another concurrent attempt
      // already claimed this entry, so bail before touching anything else.
      const selfClaim = await tx.ratingLobbyEntry.updateMany({
        where: { id: myEntry.id, status: LobbyEntryStatus.WAITING },
        data: {
          status: LobbyEntryStatus.PAIRED,
          pairingMethod: PairingMethod.AUTO,
        },
      });
      if (selfClaim.count === 0) return null;

      // Candidates within MY reach on both region and rating — the other half
      // (their own settings covering me back) is checked in JS below, since it
      // depends on each candidate's own values rather than a single filterable
      // column.
      const candidates = await tx.ratingLobbyEntry.findMany({
        where: {
          status: LobbyEntryStatus.WAITING,
          expiresAt: { gt: new Date() },
          userId: { notIn: [userId, ...blockedIds] },
          id: { not: myEntry.id },
          // Modes are separate queues: somebody who asked for assigned
          // fighters must not be handed a normal set, or the other way round.
          mode: myEntry.mode,
          user: {
            // See sweepLobbyPairing: a ban has to remove someone from the
            // candidate pool too, not just stop them re-queueing.
            status: { not: UserStatus.BANNED },
            ...(myReach ? { region: { in: myReach } } : {}),
            // Narrowed in SQL on the same columns the check below compares,
            // or the pre-filter would drop candidates the mode considers
            // perfectly close before anything got to look at them. Which of
            // the candidate's two 1v1 columns counts depends on their own
            // isPracticing, which SQL can't see from here, so it keeps a
            // candidate matching on either — the JS check below then judges
            // them on the right one.
            ...(myEffectiveGap !== null
              ? myEntry.mode === MatchMode.RANDITTO
                ? {
                    randittoRating: {
                      gte: myQueueRating - myEffectiveGap,
                      lte: myQueueRating + myEffectiveGap,
                    },
                  }
                : {
                    OR: [
                      { rating: { gte: myQueueRating - myEffectiveGap, lte: myQueueRating + myEffectiveGap } },
                      { practiceRating: { gte: myQueueRating - myEffectiveGap, lte: myQueueRating + myEffectiveGap } },
                    ],
                  }
              : {}),
          },
        },
        orderBy: { joinedAt: "asc" },
        take: 20,
        include: {
          user: {
            select: {
              region: true,
              maxMatchDistanceKm: true,
              rating: true,
              practiceRating: true,
              randittoRating: true,
              maxRatingGap: true,
              gamesPlayed: true,
              practiceGamesPlayed: true,
              randittoGamesPlayed: true,
              rematchCooldownHours: true,
              wiredConnection: true,
              requireWiredOpponent: true,
              avoidPracticeOpponents: true,
              widenFiltersWhileWaiting: true,
            },
          },
        },
      });
      // The mode is filtered in SQL just above, and then again here. The
      // belt-and-braces is not theoretical: on randitto's launch day four
      // sets still came out crossed — a standard player polling, a randitto
      // waiter as the candidate — with the SQL filter present and deployed,
      // so something between this query and the rows it returned was not
      // honouring it. A JS equality check cannot be dropped by whatever that
      // was, and the tripwire below records it if it happens again.
      const wrongMode = candidates.filter((c) => c.mode !== myEntry.mode);
      if (wrongMode.length > 0) {
        console.error(
          "attemptPairing: SQL mode filter leaked candidates — rejected in JS",
          JSON.stringify({
            myEntryId: myEntry.id,
            myMode: myEntry.mode,
            leaked: wrongMode.map((c) => ({ id: c.id, mode: c.mode })),
          }),
        );
      }
      const candidate = candidates.find((c) => {
        const waited = Date.now() - c.joinedAt.getTime();
        // The number this candidate is queuing as — practice track included.
        const candidateRating = queueRating(c.user, myEntry.mode, c.isPracticing);
        return (
          c.mode === myEntry.mode &&
          // Measured from the candidate's own joinedAt, not mine: each side's
          // filters widen on their own wait, so a candidate who just arrived
          // is still judged by their strict radius while one who has been
          // sitting here for ten minutes is judged by their widened one.
          regionReachAllows(c.user.region, effectiveMaxMatchDistanceKm(c.user, waited), myRegion) &&
          // Both bands, checked here rather than left to the pre-filter above.
          // The pre-filter cannot tell which of a candidate's 1v1 columns
          // their isPracticing makes current, so it keeps them if either is in
          // range — and my own band has to be applied to the number they are
          // actually queuing as, not to whichever column let them through.
          // See queueRating: randitto has its own ladder, and a practising
          // candidate is judged on the practice rating they brought to this
          // set rather than their main one.
          ratingGapAllows(myQueueRating, candidateRating, myEffectiveGap) &&
          ratingGapAllows(myQueueRating, candidateRating, entryGap(c.user, c, waited)) &&
          rematchCooldownAllows(recentOpponents.get(c.userId), me.rematchCooldownHours, c.user.rematchCooldownHours) &&
          wiredRequirementAllows(me, c.user) &&
          practiceMatchAllowed(
            {
              isPracticing: myEntry.isPracticing,
              avoidPracticeOpponents: me.avoidPracticeOpponents,
            },
            {
              isPracticing: c.isPracticing,
              avoidPracticeOpponents: c.user.avoidPracticeOpponents,
            },
          )
        );
      });
      // No one to pair with this tick — release the self-claim above so
      // this entry goes back to WAITING instead of getting stuck PAIRED
      // with no match to show for it.
      if (!candidate) {
        await tx.ratingLobbyEntry.update({
          where: { id: myEntry.id },
          data: {
            status: LobbyEntryStatus.WAITING,
            pairingMethod: PairingMethod.MANUAL,
          },
        });
        return null;
      }

      // Atomically claim the candidate the same way — if someone else
      // (another concurrent attemptPairing call, from any user) claimed it
      // first, release our own self-claim and bail rather than leaving
      // myEntry stuck PAIRED with nothing to show for it.
      const claim = await tx.ratingLobbyEntry.updateMany({
        where: { id: candidate.id, status: LobbyEntryStatus.WAITING },
        data: {
          status: LobbyEntryStatus.PAIRED,
          pairingMethod: PairingMethod.AUTO,
        },
      });
      if (claim.count === 0) {
        await tx.ratingLobbyEntry.update({
          where: { id: myEntry.id },
          data: {
            status: LobbyEntryStatus.WAITING,
            pairingMethod: PairingMethod.MANUAL,
          },
        });
        return null;
      }

      // Last line of defence before the row that actually costs someone a
      // set on a ladder they never queued for.
      if (candidate.mode !== myEntry.mode) {
        console.error("attemptPairing: refusing to create a crossed match", candidate.mode, myEntry.mode);
        throw new Error("mode mismatch between paired lobby entries");
      }

      const match = await tx.ratingMatch.create({
        data: {
          player1Id: candidate.userId,
          player2Id: userId,
          pairingMethod: PairingMethod.AUTO,
          status: MatchStatus.PENDING_REPORT,
          expiresAt: new Date(Date.now() + MATCH_TTL_MS),
          player1IsPracticing: candidate.isPracticing,
          player2IsPracticing: myEntry.isPracticing,
          mode: myEntry.mode,
          ...resolvePrefilledRoom(candidate, myEntry),
        },
      });

      // matchId and pairedEntryId are unique on RatingLobbyEntry, so only the
      // candidate (already claimed above) records them; the joining side is
      // just marked PAIRED and its match is found by player lookup instead.
      await tx.ratingLobbyEntry.update({
        where: { id: candidate.id },
        data: { matchId: match.id, pairedEntryId: myEntry.id },
      });

      return match;
    }, TX_OPTIONS),
  );
}

// Runs a best-effort notification (a push and/or DM to both players, or a
// queue-opportunity ping to candidates) once the response has been sent.
//
// push-server (and discord-bot) document these as "never throws", but their
// bodies make unguarded prisma calls, so a transient DB error would have
// propagated out of joinLobbyAndTryPair *after* the match was already created
// — failing the Server Action's response and, because that action's error path
// used to skip revalidatePath, leaving the client with no poller at all until a
// reload. Deferring them the same way free-battle.ts and character-guides.ts do
// also stops a slow candidate scan from holding up the re-render that actually
// shows the player their match. after() throws outside a real request scope
// (integration tests, one-off scripts) — a deliberate no-op there.
function deferNotification(notify: () => Promise<unknown>) {
  try {
    after(notify);
  } catch {
    // See comment above.
  }
}

// The "match found" DM copy, mirroring MATCH_FOUND_MESSAGES in push-server.ts
// — same event, same en/es split by the player's preferredLanguage.
const MATCH_FOUND_DM: Record<Lang, (link: string) => string> = {
  en: (link: string) => `🎮 Match found! You've been paired — head to the Lobby to play: ${link}`,
  es: (link: string) => `🎮 ¡Partida encontrada! Te emparejaron — ve a la Sala para jugar: ${link}`,
};

// DMs both players through the Discord bot once a match exists, alongside the
// browser push from notifyMatchFoundToUsers. Kept separate from that push
// rather than folded into it because the two channels are configured
// independently (DISCORD_BOT_TOKEN vs the VAPID keys) — gating the DM behind
// pushConfigured, or the push behind the bot token, would silently drop one
// channel whenever only the other is set up. Best-effort like every other DM
// (sendDiscordDM swallows failures for players the bot can't reach), and
// deferred so a slow Discord round-trip can't delay the join response.
// Exported so integration tests can call it directly, same reasoning as
// notifyMatchmakingSubscribers in free-battle.ts.
export async function notifyMatchFoundViaDiscord(player1Id: string, player2Id: string) {
  const players = await prisma.user.findMany({
    where: { id: { in: [player1Id, player2Id] } },
    select: {
      discordId: true,
      preferredLanguage: true,
      notificationsDisabled: true,
    },
  });
  const link = `${siteOrigin()}/lobby`;
  for (const player of players) {
    if (!isNotificationEnabled(player, "DM_MATCH_FOUND")) continue;
    const copy = MATCH_FOUND_DM[asLang(player.preferredLanguage) ?? DEFAULT_LANG];
    await sendDiscordDM(player.discordId, copy(link));
  }
}

// Both match-found channels together — the browser push and the Discord DM —
// fired wherever a match is created. Deferred as two separate callbacks so a
// failure in one never blocks the other.
function deferMatchFoundNotifications(player1Id: string, player2Id: string) {
  deferNotification(() => notifyMatchFoundToUsers(player1Id, player2Id));
  deferNotification(() => notifyMatchFoundViaDiscord(player1Id, player2Id));
}

export async function joinLobbyAndTryPair(
  userId: string,
  isPracticingArg = false,
  existingRoomCode: string | null = null,
  mode: MatchMode = MatchMode.STANDARD,
) {
  await assertQueueOpen();
  // Randitto has its own rating track (see trackFor), so the practice flag
  // has nothing to express on it — forced off rather than carried, to keep a
  // fourth "practising at randitto" ladder from existing by accident.
  const isPracticing = mode === MatchMode.RANDITTO ? false : isPracticingArg;
  const [waitingEntry, unresolvedMatch, me, blockedIds, recentOpponents] = await Promise.all([
    prisma.ratingLobbyEntry.findFirst({
      where: { userId, status: LobbyEntryStatus.WAITING },
    }),
    getUnresolvedMatchForUser(userId),
    prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        region: true,
        maxMatchDistanceKm: true,
        rating: true,
        practiceRating: true,
        randittoRating: true,
        maxRatingGap: true,
        gamesPlayed: true,
        practiceGamesPlayed: true,
        randittoGamesPlayed: true,
        rematchCooldownHours: true,
        wiredConnection: true,
        requireWiredOpponent: true,
        avoidPracticeOpponents: true,
        widenFiltersWhileWaiting: true,
        queueCooldownUntil: true,
      },
    }),
    getBlockedEitherWayIds(userId),
    getRecentOpponentTimestamps(userId),
  ]);
  // A resolved (CONFIRMED/DISPUTED) match no longer blocks requeueing, even
  // though its RatingLobbyEntry rows are still sitting there as PAIRED.
  if (unresolvedMatch) return getActiveLobbyEntry(userId);
  if (waitingEntry) {
    // Still genuinely waiting — same expiry rule getActiveLobbyEntry and every
    // pairing path now apply — so hand back the current state rather than
    // queueing this player a second time.
    if (waitingEntry.expiresAt.getTime() > Date.now()) return getActiveLobbyEntry(userId);
    // Expired, just not swept yet by the cron finalizer. It still occupies the
    // unique partial index on (userId) WHERE status = 'WAITING', so retire it
    // here or the create below fails P2002 and this player can never requeue.
    // Conditional update, so a concurrent join racing us just sees a no-op.
    await prisma.ratingLobbyEntry.updateMany({
      where: { id: waitingEntry.id, status: LobbyEntryStatus.WAITING },
      data: { status: LobbyEntryStatus.EXPIRED },
    });
  }

  if (existingRoomCode && !ROOM_CODE_PATTERN.test(existingRoomCode)) {
    throw new LocalizedError({
      en: "Room code must be exactly 5 characters (A-Z or 0-9)",
      es: "El código de sala debe tener exactamente 5 caracteres (A-Z o 0-9)",
    });
  }

  const now = new Date();

  // Escalating penalty for getting auto-forfeited via AFK timeout (see
  // applyTimeoutCooldown) — repeated no-shows shouldn't just cost the
  // ghosted opponent's time with zero consequence for the one who dodged.
  if (me.queueCooldownUntil && me.queueCooldownUntil > now) {
    const minutesLeft = Math.ceil((me.queueCooldownUntil.getTime() - now.getTime()) / (60 * 1000));
    throw new LocalizedError({
      en: `You timed out of your last match — you can queue again in ${minutesLeft} minute${minutesLeft === 1 ? "" : "s"}.`,
      es: `Se te acabó el tiempo en tu última partida — puedes volver a la cola en ${minutesLeft} minuto${minutesLeft === 1 ? "" : "s"}.`,
    });
  }

  // Where matching is same-or-nearby-region, a region has to be set first so
  // there is something to compare, and either side's own match distance
  // setting can widen or narrow how far that reaches. Where it isn't (see
  // DISTANCE_MATCHMAKING), region is a profile attribute and never blocks a
  // join — demanding one would be asking for a value nothing then reads.
  const myRegion = me.region;
  if (DISTANCE_MATCHMAKING && !myRegion) {
    throw new LocalizedError({
      en: "Set your region before joining the queue — you'll only be matched with players within your chosen match distance.",
      es: "Elige tu región antes de entrar a la cola — solo te emparejaremos con jugadores dentro de la distancia que elijas.",
    });
  }
  let newEntry: Awaited<ReturnType<typeof prisma.ratingLobbyEntry.create>>;
  try {
    newEntry = await prisma.ratingLobbyEntry.create({
      data: {
        userId,
        isPracticing,
        mode,
        existingRoomCode,
        expiresAt: new Date(now.getTime() + LOBBY_ENTRY_TTL_MS),
      },
    });
  } catch (err) {
    // The waitingEntry check above is a read-then-write race: two concurrent
    // joins (two tabs both clicking Find Match, a double-fired submit) can
    // both pass it and both attempt to create a WAITING entry. The unique
    // partial index on (userId) WHERE status = 'WAITING' makes the second
    // create fail deterministically — treat it exactly like the early return
    // above: the player IS in the queue, so hand back its current state
    // (which the concurrent join may already have paired) instead of an error.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return getActiveLobbyEntry(userId);
    }
    throw err;
  }

  // Zero wait at join time, so neither of these widens anything yet; they go
  // through the same helpers as the retry path below purely so a future change
  // to the schedule cannot apply to one path and not the other.
  const myReach = regionReachFilter(myRegion, effectiveMaxMatchDistanceKm(me));
  const myEffectiveGap = entryGap(me, { mode, isPracticing });

  const paired = await attemptPairing({
    userId,
    myEntry: {
      id: newEntry.id,
      userId,
      isPracticing,
      mode,
      existingRoomCode,
      joinedAt: newEntry.joinedAt,
    },
    myRegion,
    me,
    myReach,
    myEffectiveGap,
    blockedIds,
    recentOpponents,
  });

  // Notify outside the transaction — a notification failure must never roll
  // back the pairing itself. Best-effort internally (see push-server and
  // discord-bot), and deferred past this response via deferNotification so a
  // slow send or a transient error in one of them can't delay or fail the join
  // either.
  if (!paired) {
    // Nobody to pair with right now — tell anyone who's opted in and could
    // actually match this join (rather than the whole subscriber list) so
    // they can jump into the queue while this entry is still WAITING. Only
    // fired from the join-time path: retryPairForWaitingUser's 5s poll and
    // the cron sweep operate on entries that already went through this
    // check once, so re-notifying there would just spam the same people.
    deferNotification(() =>
      notifyQueueOpportunitySubscribers(
        userId,
        {
          region: myRegion,
          // The rating this join is queuing as, so the ping scores candidates
          // against the same number the pairing itself will compare.
          rating: queueRating(me, mode, isPracticing),
          maxMatchDistanceKm: me.maxMatchDistanceKm,
          wiredConnection: me.wiredConnection,
          requireWiredOpponent: me.requireWiredOpponent,
        },
        myReach,
        myEffectiveGap,
      ),
    );
    return newEntry;
  }
  const entry = await getActiveLobbyEntry(userId);
  deferMatchFoundNotifications(paired.player1Id, paired.player2Id);
  return entry;
}

// Lets a player already sitting in the queue set or clear the room code they
// brought with them, without having to cancel and rejoin. Same validation as
// join time — the next pairing attempt (retryPairForWaitingUser, the sweep
// cron, or a fresh join-time check) reads existingRoomCode off the live
// entry, so the change is picked up on the very next candidate pass.
export async function updateLobbyRoomCode(userId: string, roomCode: string | null) {
  const entry = await prisma.ratingLobbyEntry.findFirst({
    where: { userId, status: LobbyEntryStatus.WAITING },
    orderBy: { joinedAt: "desc" },
  });
  if (!entry)
    throw new LocalizedError({
      en: "You're not in the queue.",
      es: "No estás en la cola.",
    });
  if (roomCode && !ROOM_CODE_PATTERN.test(roomCode)) {
    throw new LocalizedError({
      en: "Room code must be exactly 5 characters (A-Z or 0-9)",
      es: "El código de sala debe tener exactamente 5 caracteres (A-Z o 0-9)",
    });
  }
  await prisma.ratingLobbyEntry.update({
    where: { id: entry.id },
    data: { existingRoomCode: roomCode },
  });
}

// Presence heartbeat for the queue: pushes a still-live WAITING entry's
// deadline out to a full LOBBY_ENTRY_TTL_MS ahead, so a player who is actually
// waiting isn't dropped at the window mark (see that constant for why the
// entry expires at all). Called from every surface whose ~5s poll is evidence
// the player is still here — the lobby page render, the site-wide queue banner
// (which renders on every other page), and the public lobby API's GET.
//
// Renews in coarse steps — only once the entry is past the halfway point —
// rather than on every call, so a waiting player's 5s poll isn't a write every
// 5s; the deadline still always sits a full window ahead while they're around.
//
// Best-effort, same contract as retryPairForWaitingUser below: this runs
// inside page renders, so a failure (or no live WAITING entry at all) must
// never throw. An entry that already lapsed is left alone rather than revived —
// a player who was gone for a whole window gets the ordinary "your spot
// expired" treatment and requeues instead of silently holding a stale spot.
export async function touchWaitingLobbyEntry(userId: string) {
  if (await isQueueClosed()) return;
  const now = Date.now();
  try {
    const entry = await prisma.ratingLobbyEntry.findFirst({
      where: { userId, status: LobbyEntryStatus.WAITING },
      orderBy: { joinedAt: "desc" },
      select: { id: true, expiresAt: true },
    });
    if (!entry || entry.expiresAt.getTime() <= now) return;
    if (entry.expiresAt.getTime() - now >= LOBBY_ENTRY_TTL_MS / 2) return;
    await prisma.ratingLobbyEntry.updateMany({
      where: { id: entry.id, status: LobbyEntryStatus.WAITING },
      data: { expiresAt: new Date(now + LOBBY_ENTRY_TTL_MS) },
    });
  } catch (err) {
    console.error("touchWaitingLobbyEntry failed (non-fatal, entry lapses on its old deadline):", err);
  }
}

// The lobby page's client poller (LobbyPoller, 5s interval, kept alive in
// the background specifically while WAITING) re-renders the page constantly
// but previously only re-read status — a candidate who wasn't there at join
// time was invisible until either someone else's join-time check happened to
// notice them, or the 5-minute sweepLobbyPairing cron caught them. That gap
// is most of the p90/p99 tail on wait time. Calling this once per render
// turns the existing 5s poll into a real retry instead of relying on the
// 5-minute cron as the only fallback — same candidate logic as join time
// (attemptPairing), no matching criteria loosened, so match quality doesn't
// degrade just because someone's been waiting longer.
//
// Called straight from the lobby page's server component render (see
// src/app/lobby/page.tsx), so — same contract as notifyMatchFoundToUsers —
// this must never throw: a failed retry should just mean "no pairing found
// this tick," not a broken page for someone who's already anxiously waiting
// on a match. The 5-minute cron sweep is still there as a fallback if a
// retry tick keeps failing.
export async function retryPairForWaitingUser(userId: string) {
  if (await isQueueClosed()) return;
  try {
    const now = new Date();
    const entry = await prisma.ratingLobbyEntry.findFirst({
      where: {
        userId,
        status: LobbyEntryStatus.WAITING,
        expiresAt: { gt: now },
      },
    });
    if (!entry) return;

    const [me, blockedIds, recentOpponents] = await Promise.all([
      prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          region: true,
          maxMatchDistanceKm: true,
          rating: true,
          practiceRating: true,
          randittoRating: true,
          maxRatingGap: true,
          gamesPlayed: true,
          practiceGamesPlayed: true,
          randittoGamesPlayed: true,
          rematchCooldownHours: true,
          wiredConnection: true,
          requireWiredOpponent: true,
          avoidPracticeOpponents: true,
          widenFiltersWhileWaiting: true,
        },
      }),
      getBlockedEitherWayIds(userId),
      getRecentOpponentTimestamps(userId),
    ]);
    // Region gates joining only when the instance matches on distance; where
    // it does not, a player without one is perfectly matchable.
    if (DISTANCE_MATCHMAKING && !me.region) return;

    // This is the retry path for someone already sitting in the queue, so
    // their own wait is exactly what the provisional cap should widen
    // against — without it a provisional player searched with the strict
    // ±300 band forever, which is the case the widening exists to fix. The
    // same wait drives their own opted-in distance/gap widening.
    const waitedMs = Date.now() - entry.joinedAt.getTime();
    const myReach = regionReachFilter(me.region, effectiveMaxMatchDistanceKm(me, waitedMs));
    const myEffectiveGap = entryGap(me, entry, waitedMs);

    const paired = await attemptPairing({
      userId,
      myEntry: {
        id: entry.id,
        userId,
        isPracticing: entry.isPracticing,
        mode: entry.mode,
        existingRoomCode: entry.existingRoomCode,
        joinedAt: entry.joinedAt,
      },
      myRegion: me.region,
      me,
      myReach,
      myEffectiveGap,
      blockedIds,
      recentOpponents,
    });
    if (paired) deferMatchFoundNotifications(paired.player1Id, paired.player2Id);
  } catch (err) {
    console.error("retryPairForWaitingUser failed (non-fatal, will retry next poll or cron sweep):", err);
  }
}

// Creates a match and its pair of already-PAIRED lobby entries directly,
// bypassing the WAITING queue entirely — for callers (like a mutual rematch
// request) where the two players are already decided rather than being
// matched from a pool. Only one entry (player1's) records matchId/pairedEntryId,
// same as joinLobbyAndTryPair above — the other side's match is found by
// player lookup via getActiveLobbyEntry. Defaults to non-practice for either
// side — a rematch (the only current caller) passes through whatever each
// player's own setting was on the match being repeated, so it doesn't
// silently flip someone's practice set into one that counts toward their
// real rating.
export async function createDirectMatch(
  tx: Prisma.TransactionClient,
  player1Id: string,
  player2Id: string,
  pairingMethod: PairingMethod,
  player1IsPracticing = false,
  player2IsPracticing = false,
  // Carried for the same reason the practice flags are: a rematch out of a
  // randitto set has to stay randitto, or accepting one would drop both
  // players into an ordinary rated match without either of them asking.
  mode: MatchMode = MatchMode.STANDARD,
) {
  await assertQueueOpen();
  const now = new Date();
  const match = await tx.ratingMatch.create({
    data: {
      player1Id,
      player2Id,
      pairingMethod,
      status: MatchStatus.PENDING_REPORT,
      expiresAt: new Date(now.getTime() + MATCH_TTL_MS),
      player1IsPracticing,
      player2IsPracticing,
      mode,
    },
  });

  const entry2 = await tx.ratingLobbyEntry.create({
    data: {
      userId: player2Id,
      status: LobbyEntryStatus.PAIRED,
      pairingMethod,
      isPracticing: player2IsPracticing,
      mode,
      expiresAt: new Date(now.getTime() + LOBBY_ENTRY_TTL_MS),
    },
  });
  await tx.ratingLobbyEntry.create({
    data: {
      userId: player1Id,
      status: LobbyEntryStatus.PAIRED,
      pairingMethod,
      isPracticing: player1IsPracticing,
      mode,
      matchId: match.id,
      pairedEntryId: entry2.id,
      expiresAt: new Date(now.getTime() + LOBBY_ENTRY_TTL_MS),
    },
  });

  return match;
}

// Why a challenge link takes two yeses, not one.
//
// A player pastes their own link (see src/app/vs/[id]) wherever their people
// are, and someone there asks them for a match. Every other pairing path
// needs both players sitting in the queue at the same moment, which a thin
// queue at an off hour never has — this one reaches the people who are in
// Discord but not on the site.
//
// The click cannot be the whole of it. Whoever opens the link has the host's
// page in front of them: rating, the characters they actually play, and the
// two players' own record against each other. The host cannot see who is
// about to click. Pairing on the click alone would hand one side a free pick
// of opponent — find someone whose record against you is good, wait for their
// link to go live, take the set — while the other side only learns who it was
// once the match existed. So the click opens a request, the host answers it
// with the same information in front of them, and neither player ends up in a
// set the other one picked for them.
//
// Both sides also have to be present, and neither presence is assumed. The
// host's is their own live WAITING entry, renewed by the lobby page's poll and
// lapsing LOBBY_ENTRY_TTL_MS after those polls stop. The asker's is the
// request itself, renewed by their page's poll on the same principle (see
// CHALLENGE_REQUEST_TTL_MS). A link that outlives either of them does
// nothing, which is what stops a day-old paste in some channel from dropping
// a player who left hours ago into a rated set they would lose on the
// no-report clock.
//
// Every filter the queue would have applied still applies, deliberately: the
// link skips the wait for an opponent, not the rules about who an acceptable
// one is. They are checked twice — when the request is made, so an impossible
// match is refused before the host is bothered with it, and again when the
// host accepts, because anything can have changed in between.
export type ChallengeRefusal =
  | "SELF"
  | "QUEUE_CLOSED"
  | "NOT_QUEUED"
  | "BANNED"
  | "BLOCKED"
  | "ALREADY_PLAYING"
  | "QUEUE_COOLDOWN"
  | "MODE_MISMATCH"
  | "NO_REGION"
  | "FILTERS"
  | "TAKEN"
  | "REQUEST_GONE";

// How long an unanswered request stays answerable. Short on purpose: it says
// "I am at my keyboard right now, asking", and the asker's own page pushes it
// forward every poll for as long as they are actually there.
export const CHALLENGE_REQUEST_TTL_MS = 90 * 1000;

// Everything canMatch judges a side on, plus the columns the checks around it
// read. Same list as the join path's own select (see joinLobbyAndTryPair),
// read for both players rather than one: canMatch judges a pair, and the
// host's settings count for exactly as much as the asker's.
const CHALLENGE_CANDIDATE_SELECT = {
  region: true,
  maxMatchDistanceKm: true,
  rating: true,
  practiceRating: true,
  randittoRating: true,
  maxRatingGap: true,
  gamesPlayed: true,
  practiceGamesPlayed: true,
  randittoGamesPlayed: true,
  rematchCooldownHours: true,
  wiredConnection: true,
  requireWiredOpponent: true,
  avoidPracticeOpponents: true,
  widenFiltersWhileWaiting: true,
  status: true,
  queueCooldownUntil: true,
} as const;

// The one set of rules, run at both ends of the handshake. Returns the two
// sides when it passes, so the caller that pairs does not read them again.
async function challengeEligibility(hostId: string, requesterId: string) {
  if (hostId === requesterId) return { ok: false as const, reason: "SELF" as const };
  if (await isQueueClosed()) return { ok: false as const, reason: "QUEUE_CLOSED" as const };

  const now = new Date();
  const liveEntry = { status: LobbyEntryStatus.WAITING, expiresAt: { gt: now } } as const;
  const [hostEntry, requesterEntry, host, requester, blockedIds, recentOpponents, hostInMatch, requesterInMatch] =
    await Promise.all([
      prisma.ratingLobbyEntry.findFirst({ where: { userId: hostId, ...liveEntry } }),
      prisma.ratingLobbyEntry.findFirst({ where: { userId: requesterId, ...liveEntry } }),
      prisma.user.findUnique({ where: { id: hostId }, select: CHALLENGE_CANDIDATE_SELECT }),
      prisma.user.findUnique({ where: { id: requesterId }, select: CHALLENGE_CANDIDATE_SELECT }),
      getBlockedEitherWayIds(requesterId),
      getRecentOpponentTimestamps(requesterId),
      getUnresolvedMatchForUser(hostId),
      getUnresolvedMatchForUser(requesterId),
    ]);

  if (!host || !requester) return { ok: false as const, reason: "NOT_QUEUED" as const };
  if (requester.status === UserStatus.BANNED) return { ok: false as const, reason: "BANNED" as const };
  // A player banned mid-wait keeps a WAITING row until something sweeps it,
  // and every other pairing path excludes them explicitly for that reason —
  // this must not become the one that still matches against them. Reported as
  // NOT_QUEUED rather than BANNED: whether someone else is banned is not the
  // asker's business.
  if (host.status === UserStatus.BANNED) return { ok: false as const, reason: "NOT_QUEUED" as const };
  // Checked ahead of the host's entry, because this is the ordinary way a
  // pasted link runs out: somebody — another asker, or the queue itself — got
  // them first, and "taken" is what that is from here.
  if (hostInMatch) return { ok: false as const, reason: "TAKEN" as const };
  if (requesterInMatch) return { ok: false as const, reason: "ALREADY_PLAYING" as const };
  if (!hostEntry) return { ok: false as const, reason: "NOT_QUEUED" as const };
  if (blockedIds.includes(hostId)) return { ok: false as const, reason: "BLOCKED" as const };
  if (requester.queueCooldownUntil && requester.queueCooldownUntil > now) {
    return { ok: false as const, reason: "QUEUE_COOLDOWN" as const };
  }
  // Modes are separate queues. Without this, an asker already waiting in the
  // other one gets pulled across it by their own click (the mismatch
  // sweepLobbyPairing guards against from the other direction).
  if (requesterEntry && requesterEntry.mode !== hostEntry.mode) {
    return { ok: false as const, reason: "MODE_MISMATCH" as const };
  }
  // Region gates joining only where the instance matches on distance; see
  // retryPairForWaitingUser, which bails on the same condition. Its own
  // refusal rather than one more FILTERS, because it is the one an asker can
  // actually fix — and the people arriving from a pasted link are exactly the
  // brand-new accounts that have never been to Settings.
  if (DISTANCE_MATCHMAKING && !requester.region) return { ok: false as const, reason: "NO_REGION" as const };

  // The asker usually has no entry of their own — they came from a link, not
  // the queue — so their side is a non-practising entrant on the host's mode,
  // joining now. An asker who *was* queued keeps their own choices.
  const requesterSide = {
    userId: requesterId,
    id: requesterEntry?.id ?? null,
    isPracticing: requesterEntry?.isPracticing ?? false,
    mode: hostEntry.mode,
    joinedAt: requesterEntry?.joinedAt ?? now,
    existingRoomCode: requesterEntry?.existingRoomCode ?? null,
  };
  if (
    !canMatch(
      { ...host, mode: hostEntry.mode, isPracticing: hostEntry.isPracticing },
      { ...requester, mode: requesterSide.mode, isPracticing: requesterSide.isPracticing },
      recentOpponents.get(hostId),
      // The host's own wait widens their filters exactly as it does in the
      // queue — they have been sitting there for it. The asker's is zero
      // unless they were queued too: one click is not a wait.
      { a: now.getTime() - hostEntry.joinedAt.getTime(), b: now.getTime() - requesterSide.joinedAt.getTime() },
    ) ||
    !practiceMatchAllowed(
      { isPracticing: hostEntry.isPracticing, avoidPracticeOpponents: host.avoidPracticeOpponents },
      { isPracticing: requesterSide.isPracticing, avoidPracticeOpponents: requester.avoidPracticeOpponents },
    )
  ) {
    return { ok: false as const, reason: "FILTERS" as const };
  }

  return { ok: true as const, now, hostId, hostEntry, requesterSide };
}

// The asker's half: opens a request the host can answer. Runs the full rule
// set first, so a match the queue would never have made is refused here
// rather than after the host has already said yes to it.
export async function requestChallenge(
  hostId: string,
  requesterId: string,
): Promise<{ ok: true; requestId: string } | { ok: false; reason: ChallengeRefusal }> {
  const eligible = await challengeEligibility(hostId, requesterId);
  if (!eligible.ok) return eligible;

  const expiresAt = new Date(eligible.now.getTime() + CHALLENGE_REQUEST_TTL_MS);
  // One live row per pair, which the partial unique index also enforces: a
  // double-clicked ask should renew the request the host is looking at, not
  // stack a second one for them to answer twice.
  const existing = await prisma.challengeRequest.findFirst({
    where: { hostId, requesterId, status: ChallengeRequestStatus.PENDING },
  });
  if (existing) {
    await prisma.challengeRequest.update({ where: { id: existing.id }, data: { expiresAt } });
    return { ok: true, requestId: existing.id };
  }
  const created = await prisma.challengeRequest.create({ data: { hostId, requesterId, expiresAt } });
  return { ok: true, requestId: created.id };
}

// Keeps an unanswered request answerable while the asker is still sitting on
// the page — the request's equivalent of touchWaitingLobbyEntry, and the only
// thing standing between "asked a moment ago" and "asked, then closed the
// tab". One unconditional statement rather than a read and a conditional
// write: it runs on a poll, and the row is one the asker already owns.
export async function touchChallengeRequest(requesterId: string, requestId: string) {
  await prisma.challengeRequest.updateMany({
    where: { id: requestId, requesterId, status: ChallengeRequestStatus.PENDING },
    data: { expiresAt: new Date(Date.now() + CHALLENGE_REQUEST_TTL_MS) },
  });
}

export async function cancelChallengeRequest(requesterId: string, requestId: string) {
  await prisma.challengeRequest.updateMany({
    where: { id: requestId, requesterId, status: ChallengeRequestStatus.PENDING },
    data: { status: ChallengeRequestStatus.EXPIRED, decidedAt: new Date() },
  });
}

// The host's half: the answer. Declining is recorded rather than deleted, so
// "I was asked and said no" stays readable.
export async function respondToChallengeRequest(
  hostId: string,
  requestId: string,
  accept: boolean,
): Promise<{ ok: true; matchId: string | null } | { ok: false; reason: ChallengeRefusal }> {
  const request = await prisma.challengeRequest.findUnique({ where: { id: requestId } });
  if (!request || request.hostId !== hostId || request.status !== ChallengeRequestStatus.PENDING) {
    return { ok: false, reason: "REQUEST_GONE" };
  }
  if (!accept) {
    await prisma.challengeRequest.updateMany({
      where: { id: requestId, status: ChallengeRequestStatus.PENDING },
      data: { status: ChallengeRequestStatus.DECLINED, decidedAt: new Date() },
    });
    return { ok: true, matchId: null };
  }
  // An ask the other side has since walked away from. Retired rather than
  // left to sit, so the host's list does not keep offering it.
  if (request.expiresAt <= new Date()) {
    await prisma.challengeRequest.updateMany({
      where: { id: requestId, status: ChallengeRequestStatus.PENDING },
      data: { status: ChallengeRequestStatus.EXPIRED, decidedAt: new Date() },
    });
    return { ok: false, reason: "REQUEST_GONE" };
  }

  // Everything is checked again here. Between the ask and the answer either
  // player can have been paired by the queue, left it, been banned, or
  // changed a setting — the host's yes is a yes to the match as it stands
  // now, not as it stood when the request was made.
  const eligible = await challengeEligibility(hostId, request.requesterId);
  if (!eligible.ok) return eligible;

  const { now, hostEntry, requesterSide } = eligible;
  const matchId = await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      // Conditional claim, same as the sweep's: the host can be accepting one
      // request at the same moment the queue is pairing them with someone
      // else, and only one of those can produce a match.
      const claimIds = requesterSide.id ? [hostEntry.id, requesterSide.id] : [hostEntry.id];
      const claim = await tx.ratingLobbyEntry.updateMany({
        where: { id: { in: claimIds }, status: LobbyEntryStatus.WAITING },
        data: { status: LobbyEntryStatus.PAIRED, pairingMethod: PairingMethod.MANUAL },
      });
      if (claim.count !== claimIds.length) return null;

      // The request too, so two of the host's own pending requests accepted
      // in the same instant cannot both land.
      const answered = await tx.challengeRequest.updateMany({
        where: { id: requestId, status: ChallengeRequestStatus.PENDING },
        data: { status: ChallengeRequestStatus.ACCEPTED, decidedAt: now },
      });
      if (answered.count !== 1) return null;

      const match = await tx.ratingMatch.create({
        data: {
          player1Id: hostId,
          player2Id: requesterSide.userId,
          pairingMethod: PairingMethod.MANUAL,
          status: MatchStatus.PENDING_REPORT,
          expiresAt: new Date(now.getTime() + MATCH_TTL_MS),
          player1IsPracticing: hostEntry.isPracticing,
          player2IsPracticing: requesterSide.isPracticing,
          mode: hostEntry.mode,
          ...resolvePrefilledRoom(
            { userId: hostId, existingRoomCode: hostEntry.existingRoomCode, joinedAt: hostEntry.joinedAt },
            requesterSide,
          ),
        },
      });
      const requesterEntryId =
        requesterSide.id ??
        (
          await tx.ratingLobbyEntry.create({
            data: {
              userId: requesterSide.userId,
              status: LobbyEntryStatus.PAIRED,
              pairingMethod: PairingMethod.MANUAL,
              isPracticing: requesterSide.isPracticing,
              mode: requesterSide.mode,
              expiresAt: new Date(now.getTime() + LOBBY_ENTRY_TTL_MS),
            },
          })
        ).id;
      // Only one side records matchId/pairedEntryId — see joinLobbyAndTryPair.
      await tx.ratingLobbyEntry.update({
        where: { id: hostEntry.id },
        data: { matchId: match.id, pairedEntryId: requesterEntryId },
      });
      await tx.challengeRequest.update({ where: { id: requestId }, data: { matchId: match.id } });
      // Both players are now in a match, so every other ask either of them is
      // part of is moot. Retired rather than declined: nobody answered them.
      await tx.challengeRequest.updateMany({
        where: {
          status: ChallengeRequestStatus.PENDING,
          id: { not: requestId },
          OR: [
            { hostId },
            { requesterId: hostId },
            { hostId: requesterSide.userId },
            { requesterId: requesterSide.userId },
          ],
        },
        data: { status: ChallengeRequestStatus.EXPIRED, decidedAt: now },
      });
      return match.id;
    }, TX_OPTIONS),
  );
  if (!matchId) return { ok: false, reason: "TAKEN" };
  // Both of them are somewhere else — the host on the lobby tab they left
  // open, the asker on the challenge page — so they find out the same way an
  // auto-pairing tells them.
  deferMatchFoundNotifications(hostId, requesterSide.userId);
  return { ok: true, matchId };
}

// A burst of near-simultaneous joins can each fail to see one another as a
// candidate (nobody else has committed yet when they check) and pile up as
// WAITING even though plenty of mutual partners exist. Rather than only
// pairing opportunistically at join time, the cron finalizer sweeps the
// queue periodically and pairs up whoever's left waiting.
//
// One side of a prospective pair: the entry's own practising/mode flags plus
// the user columns the checks below read. Which rating a side is judged on is
// not baked in here — see queueRating.
type MatchCandidate = {
  region: string | null;
  maxMatchDistanceKm: number | null;
  rating: number;
  practiceRating: number;
  randittoRating: number;
  maxRatingGap: number | null;
  gamesPlayed: number;
  practiceGamesPlayed: number;
  randittoGamesPlayed: number;
  rematchCooldownHours: number | null;
  wiredConnection: boolean;
  requireWiredOpponent: boolean;
  widenFiltersWhileWaiting: boolean;
  mode: MatchMode;
  isPracticing: boolean;
};

function canMatch(
  a: MatchCandidate,
  b: MatchCandidate,
  lastMatchAt: Date | undefined,
  // How long each side has been queued, so a provisional player's rating-gap
  // cap can relax the longer the strict band has failed them (see
  // effectiveMaxRatingGap), and so an opted-in player's own distance and gap
  // widen on their own wait. Defaults to 0 = the original strict behaviour.
  waits: { a: number; b: number } = { a: 0, b: 0 },
) {
  // The rating each side brings to the set, on the track its entry is playing
  // for — a practising player is their practice rating here, exactly as in
  // attemptPairing.
  const aRating = queueRating(a, a.mode, a.isPracticing);
  const bRating = queueRating(b, b.mode, b.isPracticing);
  return (
    regionReachAllows(a.region, effectiveMaxMatchDistanceKm(a, waits.a), b.region) &&
    regionReachAllows(b.region, effectiveMaxMatchDistanceKm(b, waits.b), a.region) &&
    ratingGapAllows(aRating, bRating, entryGap(a, a, waits.a)) &&
    ratingGapAllows(aRating, bRating, entryGap(b, b, waits.b)) &&
    rematchCooldownAllows(lastMatchAt, a.rematchCooldownHours, b.rematchCooldownHours) &&
    wiredRequirementAllows(a, b)
  );
}

export async function sweepLobbyPairing(maxPairs = 50) {
  if (await isQueueClosed()) return 0;
  let paired = 0;
  const now = new Date();
  const blockedPairs = await getAllBlockedPairKeys();
  const recentMatchPairs = await getRecentMatchPairTimestamps();

  // Region matching isn't a strict single-bucket split anymore — a wide
  // enough match distance can pair with anyone — so straggler pairing
  // greedily scans for the oldest eligible partner per entry instead of
  // grouping by region. The waiting queue is small enough in practice for
  // this to be cheap; read once up front since membership doesn't change
  // mid-sweep.
  const waiting = await prisma.ratingLobbyEntry.findMany({
    // Banned accounts are excluded here as well as at join time: the join
    // check only stops them entering the queue, so without this a player
    // banned while already waiting stayed a live candidate and kept getting
    // matched — the ban looked like it simply hadn't worked.
    where: {
      status: LobbyEntryStatus.WAITING,
      expiresAt: { gt: now },
      user: { status: { not: UserStatus.BANNED } },
    },
    orderBy: { joinedAt: "asc" },
    include: {
      user: {
        select: {
          region: true,
          maxMatchDistanceKm: true,
          rating: true,
          practiceRating: true,
          randittoRating: true,
          maxRatingGap: true,
          gamesPlayed: true,
          practiceGamesPlayed: true,
          randittoGamesPlayed: true,
          rematchCooldownHours: true,
          wiredConnection: true,
          requireWiredOpponent: true,
          avoidPracticeOpponents: true,
          widenFiltersWhileWaiting: true,
        },
      },
    },
  });

  // One clock for the whole sweep so every pair is judged against the same
  // instant rather than drifting as the loop runs.
  const sweepNow = Date.now();
  const used = new Set<string>();
  for (let i = 0; i < waiting.length && paired < maxPairs; i++) {
    const a = waiting[i];
    if (used.has(a.id)) continue;

    for (let j = i + 1; j < waiting.length; j++) {
      const b = waiting[j];
      const pairKey = blockPairKey(a.userId, b.userId);
      if (
        used.has(b.id) ||
        // Modes are separate queues. Without this the sweep paired a randitto
        // waiter with a standard one and, because the create below left mode
        // unset, produced a STANDARD match — so somebody who asked for
        // assigned fighters got an ordinary rated set instead. Join-time
        // pairing had this check from the start; this path is the one that
        // runs for anyone still waiting after it, which is exactly the people
        // a thinly-used new mode consists of.
        a.mode !== b.mode ||
        blockedPairs.has(pairKey) ||
        !canMatch(
          { ...a.user, mode: a.mode, isPracticing: a.isPracticing },
          { ...b.user, mode: b.mode, isPracticing: b.isPracticing },
          recentMatchPairs.get(pairKey),
          {
            a: sweepNow - a.joinedAt.getTime(),
            b: sweepNow - b.joinedAt.getTime(),
          },
        ) ||
        !practiceMatchAllowed(
          {
            isPracticing: a.isPracticing,
            avoidPracticeOpponents: a.user.avoidPracticeOpponents,
          },
          {
            isPracticing: b.isPracticing,
            avoidPracticeOpponents: b.user.avoidPracticeOpponents,
          },
        )
      )
        continue;

      const madeMatch = await withTransientRetry(() =>
        prisma.$transaction(async (tx) => {
          // Claim both atomically so a join happening at the same moment can't
          // grab one of them out from under this sweep.
          const claim = await tx.ratingLobbyEntry.updateMany({
            where: {
              id: { in: [a.id, b.id] },
              status: LobbyEntryStatus.WAITING,
            },
            data: {
              status: LobbyEntryStatus.PAIRED,
              pairingMethod: PairingMethod.AUTO,
            },
          });
          if (claim.count !== 2) return null;

          const match = await tx.ratingMatch.create({
            data: {
              player1Id: a.userId,
              player2Id: b.userId,
              pairingMethod: PairingMethod.AUTO,
              status: MatchStatus.PENDING_REPORT,
              expiresAt: new Date(now.getTime() + MATCH_TTL_MS),
              player1IsPracticing: a.isPracticing,
              player2IsPracticing: b.isPracticing,
              mode: a.mode,
              ...resolvePrefilledRoom(a, b),
            },
          });
          // Only one side records matchId/pairedEntryId — see the join-time
          // pairing above for why (unique per RatingLobbyEntry).
          await tx.ratingLobbyEntry.update({
            where: { id: a.id },
            data: { matchId: match.id, pairedEntryId: b.id },
          });
          return { player1Id: a.userId, player2Id: b.userId };
        }, TX_OPTIONS),
      );
      if (madeMatch) {
        used.add(a.id);
        used.add(b.id);
        paired++;
        deferMatchFoundNotifications(madeMatch.player1Id, madeMatch.player2Id);
      }
      break;
    }
  }
  return paired;
}

export async function cancelLobbyEntry(userId: string) {
  await prisma.ratingLobbyEntry.updateMany({
    where: { userId, status: LobbyEntryStatus.WAITING },
    data: { status: LobbyEntryStatus.CANCELLED, cancelledAt: new Date() },
  });
}

export async function setMatchRoomCode(userId: string, matchId: string, roomCode: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }
  // Room hosting is assigned, not first-come — only the derived host has a
  // code to enter, the other side just reads it. See getRoomHostId.
  if (getRoomHostId(match) !== userId) {
    throw new LocalizedError({
      en: "Only the assigned host can set the room code",
      es: "Solo el anfitrión asignado puede poner el código de sala",
    });
  }
  if (!/^[A-Z0-9]{5}$/.test(roomCode)) {
    throw new LocalizedError({
      en: "Room code must be exactly 5 characters (A-Z or 0-9)",
      es: "El código de sala debe tener exactamente 5 caracteres (A-Z o 0-9)",
    });
  }
  await prisma.ratingMatch.update({
    where: { id: matchId },
    data: { roomCode, roomCodeSetById: userId },
  });
}
