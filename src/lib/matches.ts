import { prisma, TX_OPTIONS, withTransientRetry } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import {
  LobbyEntryStatus,
  MatchMode,
  MatchStatus,
  ConfirmationMethod,
  PairingMethod,
  RatingAlgorithm,
  UserStatus,
} from "@/generated/prisma/enums";
import {
  CANCEL_SUSPEND_DURATION_HOURS,
  isCancelSuspendThreshold,
  isCancelWarningThreshold,
  isWiredClaimUntrustworthy,
} from "@/lib/account";
import { isMainTrack, readTrack, trackFor, writeTrack, type RatingTrack } from "@/lib/rating-track";
import { getBlockedEitherWayIds } from "@/lib/blocks";
import { createDirectMatch } from "@/lib/lobby";
import { recomputeCharacterUsage } from "@/lib/character-stats";
import { applyGlicko2Inactivity, applyGlicko2Result, glicko2InactivityPeriods } from "@/lib/glicko2";
import { REMATCH_CHAIN_WINDOW_MS, rematchResultWeight } from "@/lib/rematch-chain";
import { sendDiscordDM } from "@/lib/discord-bot";
import { isNotificationEnabled } from "@/lib/notifications";
import { computeTierChange, deferTierChange } from "@/lib/rank-roles";
import { isEffectiveGoldSupporter } from "@/lib/supporters";
import { deferMatchStreamCapture } from "@/lib/match-streams";
import { NEXT_SEASON_ALGORITHM } from "@/lib/seasons";
import { LocalizedError } from "@/lib/localized-error";

// Free cancel is blocked for this long after a match is created, giving the
// opponent a moment to actually show up before the other side can bail —
// otherwise a fast-fingered player could cancel before the other side's
// client has even rendered the match, making pairing feel like a coin flip.
// Doesn't apply once the opponent has engaged (hasOpponentEngaged already
// forces Surrender by then) or once the deadline itself has passed.
export const CANCEL_GRACE_PERIOD_SECONDS = 20;

// Used as `include`, which already returns every scalar column (leftAt,
// rematchRequestedAt, etc.) by default — no need to list them here, and
// doing so breaks the query since `include` only accepts relation fields.
export const matchWithPlayers = {
  player1: {
    select: {
      id: true,
      username: true,
      avatarUrl: true,
      rating: true,
      // Gates whether the rating above is shown on the lobby match view — a
      // provisional player's number stays hidden from non-moderators (see
      // isRatingVisible).
      gamesPlayed: true,
      // Shown instead of `rating` on the lobby match view when this side is
      // isPracticing — that's the number actually feeding this match's rating
      // math (see applyEloAndConfirm), and showing the main rating instead
      // was confusing the opponent about why so little rating moved.
      practiceRating: true,
      // Gates whether the practice rating above is shown — like gamesPlayed
      // for the main rating, it stays hidden from non-moderators until the
      // player has enough practice sets (see isRatingVisible).
      practiceGamesPlayed: true,
      // Same role for the randitto ladder — see displayRating.
      randittoRating: true,
      randittoGamesPlayed: true,
      region: true,
      arenaPassword: true,
      zenMode: true,
    },
  },
  player2: {
    select: {
      id: true,
      username: true,
      avatarUrl: true,
      rating: true,
      gamesPlayed: true,
      practiceRating: true,
      practiceGamesPlayed: true,
      // Same role for the randitto ladder — see displayRating.
      randittoRating: true,
      randittoGamesPlayed: true,
      region: true,
      arenaPassword: true,
      zenMode: true,
    },
  },
} as const;

export async function getUnresolvedMatchForUser(userId: string) {
  return prisma.ratingMatch.findFirst({
    where: {
      OR: [{ player1Id: userId }, { player2Id: userId }],
      status: { in: [MatchStatus.PENDING_REPORT, MatchStatus.REPORTED] },
    },
    orderBy: { createdAt: "desc" },
    include: {
      ...matchWithPlayers,
      connectionReports: { where: { reporterId: userId }, select: { id: true } },
    },
  });
}

export async function getLatestMatchForUser(userId: string) {
  return prisma.ratingMatch.findFirst({
    where: { OR: [{ player1Id: userId }, { player2Id: userId }] },
    orderBy: { createdAt: "desc" },
    include: {
      ...matchWithPlayers,
      connectionReports: { where: { reporterId: userId }, select: { id: true } },
    },
  });
}

// Decides which player creates the in-game room. roomCodeSetById wins when
// present — set at creation time when either side (or both, in which case
// the last joiner's) of a pairing already had a room ready (see
// joinLobbyAndTryPair/sweepLobbyPairing) — since that player is host
// regardless of what the fallback below would've picked.
// Otherwise falls back to a hash of the match id, without persisting
// anything: the same id always hashes to the same player, so every read
// (page load, poll, admin view) agrees without a stored column. matchId is
// an unpredictable cuid, so this is effectively a random per-match coin
// flip, just recomputed instead of remembered.
export function getRoomHostId(match: {
  id: string;
  player1Id: string;
  player2Id: string;
  roomCodeSetById: string | null;
}): string {
  if (match.roomCodeSetById) return match.roomCodeSetById;
  let hash = 0;
  for (let i = 0; i < match.id.length; i++) {
    hash = (hash * 31 + match.id.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 2 === 0 ? match.player1Id : match.player2Id;
}

// Distinguishes a genuinely-empty match (opponent hasn't shown up at all —
// the legitimate AFK escape hatch cancelMatch exists for) from one where the
// opponent has clearly engaged, in which case backing out should cost the
// same as a real loss instead of being free (see surrenderMatch below).
// Game 1 is the only game that can possibly exist while this is still
// reachable — cancelMatch's own gameInProgress check already blocks entry
// once game 1 has a winner, so games 2+ never come into play here.
//
// Deliberately does NOT treat setting the room code as engagement (it used
// to): typing in a code takes a couple of seconds and proves nothing about
// actually sticking around to play, unlike locking a character, striking a
// stage, or commenting — a real incident had an opponent set the code then
// vanish, converting what should've been a free cancel into a ~100-point
// surrender loss the moment the other side tried to back out.
export async function hasEngaged(matchId: string, playerId: string): Promise<boolean> {
  const [comment, game] = await Promise.all([
    prisma.matchComment.findFirst({ where: { matchId, authorId: playerId } }),
    prisma.matchGame.findFirst({ where: { matchId, gameNumber: 1 } }),
  ]);
  if (comment) return true;
  if (!game) return false;

  const isActorA = game.actorAId === playerId;
  const characterLocked = isActorA ? game.actorACharacter !== null : game.actorBCharacter !== null;
  if (characterLocked) return true;

  // actorA always strikes first (see actorForStrike in lib/match-games.ts) —
  // struckStages.length past actorA's own strike count means actorB has
  // struck at least once.
  return isActorA ? game.struckStages.length > 0 : game.struckStages.length > game.actorAStrikes;
}

// Same question asked about the other side, which is what every caller
// outside cancelMatch wants — kept as its own name so those call sites still
// read as the rule they are enforcing.
export function hasOpponentEngaged(matchId: string, opponentId: string): Promise<boolean> {
  return hasEngaged(matchId, opponentId);
}

// Either player can back out unilaterally while the set is still in
// progress and the opponent genuinely hasn't shown up yet (see
// hasOpponentEngaged) — no rating impact, this is the AFK escape hatch.
// Once the opponent has clearly engaged, use surrenderMatch instead — this
// throws rather than silently charging Elo, since the caller (the lobby UI)
// is expected to have already swapped to the Surrender button by then and a
// mismatch here means something's stale. Once any game has a decided winner
// OR someone's filed a report on one (even if not yet finalized), cancelling
// is blocked entirely: a player who's losing (or has just been reported as
// having lost) shouldn't be able to erase the set out from under a
// pending/decided result instead of reporting or disputing it. (A real
// incident: a player down 2 games, with the 4th already reported against
// them, cancelled instead of letting it confirm — no Elo was ever applied
// for a match they'd clearly lost.)
export async function cancelMatch(userId: string, matchId: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }
  // REPORTED is legacy (pre-BO3) status that nothing in the current app
  // writes anymore, but old rows can still carry it — treated the same as
  // PENDING_REPORT here so a match can never get permanently stuck just
  // because of its status value.
  if (match.status !== MatchStatus.PENDING_REPORT && match.status !== MatchStatus.REPORTED) {
    throw new LocalizedError({
      en: "This match can no longer be cancelled",
      es: "Esta partida ya no se puede cancelar",
    });
  }

  const gameInProgress = await prisma.matchGame.findFirst({
    where: { matchId, OR: [{ winnerId: { not: null } }, { reportedById: { not: null } }] },
  });
  if (gameInProgress) {
    throw new LocalizedError({
      en: "Can't cancel once a game has been decided or reported — report the result or dispute it instead.",
      es: "No se puede cancelar una vez que un juego se decidió o se reportó — reporta el resultado o abre una disputa.",
    });
  }

  const opponentId = match.player1Id === userId ? match.player2Id : match.player1Id;
  if (await hasOpponentEngaged(matchId, opponentId)) {
    throw new LocalizedError({
      en: "Your opponent has already started this match, so cancel is no longer free — use Surrender instead if you want to back out (it counts as a loss).",
      es: "Tu rival ya empezó esta partida, así que cancelar ya no es gratis — usa Abandonar si quieres retirarte (cuenta como derrota).",
    });
  }

  const cancelReadyAt = match.createdAt.getTime() + CANCEL_GRACE_PERIOD_SECONDS * 1000;
  if (Date.now() < cancelReadyAt) {
    throw new LocalizedError({
      en: "Give your opponent a moment to show up — you can cancel in a few seconds.",
      es: "Dale un momento a tu rival para aparecer — podrás cancelar en unos segundos.",
    });
  }

  // Reaching here already means the opponent never engaged — that is what
  // the hasOpponentEngaged check above enforces. So the only thing left that
  // separates "they never showed up" from "I am backing out of a set I could
  // have played" is whether *this* player showed up: locking in a character,
  // striking a stage, or saying something in the match chat.
  //
  // When they did and the opponent did not, charging them a cancel punishes
  // the only side that turned up, and it does so twice over — cancelCount
  // feeds the wired-connection trust check and the auto-suspend ratio alike.
  // Waiting out CHARACTER_TIMEOUT_MS instead would have handed them the whole
  // set and charged the opponent a no-show (autoResolveStaleCharacterPick),
  // so cancelling here is already the worse outcome for them without us
  // adding to it. It cannot be gamed into a dodge either: game 1 is a blind
  // simultaneous pick (see pickGameCharacter), so locking in first reveals
  // nothing about the opponent, and a player holding information they could
  // dodge on is one whose opponent has engaged — which never gets this far.
  const selfEngaged = await hasEngaged(matchId, userId);

  const [, updatedUser] = await prisma.$transaction([
    prisma.ratingMatch.update({ where: { id: matchId }, data: { status: MatchStatus.CANCELLED } }),
    prisma.user.update({
      where: { id: userId },
      data: selfEngaged ? {} : { cancelCount: { increment: 1 } },
    }),
  ]);

  // Nothing downstream can have changed, so skip the trust/warning/suspend
  // machinery entirely rather than re-running it against an unchanged count.
  if (selfEngaged) return;

  // A self-declared wired connection stops being credible once cancels
  // pile up — clear it rather than keep pairing others against a stale claim.
  if (updatedUser.wiredConnection && isWiredClaimUntrustworthy(updatedUser.cancelCount, updatedUser.gamesPlayed)) {
    await prisma.user.update({ where: { id: userId }, data: { wiredConnection: false } });
  }

  // Only fire on the exact cancel that crosses a threshold, not every one
  // after it — the ratio only climbs from here (gamesPlayed is untouched by
  // a cancel), so re-checking against the pre-increment count is enough to
  // catch just the crossing moment. Suspend take priority: skip the warning
  // DM entirely on the same cancel that already suspends them.
  const previousCancelCount = updatedUser.cancelCount - 1;
  const justCrossedSuspend =
    !isCancelSuspendThreshold(previousCancelCount, updatedUser.gamesPlayed) &&
    isCancelSuspendThreshold(updatedUser.cancelCount, updatedUser.gamesPlayed);
  const justCrossedWarning =
    !isCancelWarningThreshold(previousCancelCount, updatedUser.gamesPlayed) &&
    isCancelWarningThreshold(updatedUser.cancelCount, updatedUser.gamesPlayed);

  if (justCrossedSuspend && updatedUser.status !== UserStatus.BANNED) {
    await prisma.user.update({
      where: { id: userId },
      data: {
        status: UserStatus.SUSPENDED,
        suspendedUntil: new Date(Date.now() + CANCEL_SUSPEND_DURATION_HOURS * 60 * 60 * 1000),
      },
    });
    if (isNotificationEnabled(updatedUser, "DM_SUSPENSION")) {
      await sendDiscordDM(
        updatedUser.discordId,
        `🚫 Your account has been suspended for ${CANCEL_SUSPEND_DURATION_HOURS} hours — you've cancelled ${updatedUser.cancelCount} matches, which crosses the threshold for a cancel-abuse pattern. Posting on Friendlies and filing new conduct reports are unavailable until it lifts; ranked play still works. If you think this is a mistake, contact a mod.`,
      );
    }
  } else if (justCrossedWarning && isNotificationEnabled(updatedUser, "DM_CANCELLATION_WARNING")) {
    await sendDiscordDM(
      updatedUser.discordId,
      `⚠️ Heads up — you've cancelled ${updatedUser.cancelCount} matches. Canceling to dodge a bad matchup, a rating gap, or an inconvenient character isn't a legitimate reason, and continuing this pattern will get your account automatically suspended. Please only cancel for real issues (opponent disappeared, an emergency, or the connection made the set unplayable).`,
    );
  }
}

// The other half of cancelMatch's split: once the opponent has clearly
// engaged (hasOpponentEngaged), backing out isn't free anymore — it costs
// the same Elo as an actual loss, applied through the same
// applyEloAndConfirm path a real result would use. Doesn't touch
// cancelCount/wired-trust/warning-suspend at all — that machinery exists to
// catch free, zero-cost dodging, which this deliberately no longer is.
// Unlike cancelMatch, NOT gated on whether a game's been decided/reported —
// surrendering never erases anything (it's still a real, counted loss), so
// there's no version of the "dodge a loss by erasing the set" exploit
// cancelMatch's gameInProgress check exists to block. A player down games
// can concede immediately instead of playing out a lost set or waiting on
// the opponent; the winner keeps their earned game wins as the historical
// score even though the set stops short of a full report.
export async function surrenderMatch(userId: string, matchId: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }
  if (match.status !== MatchStatus.PENDING_REPORT && match.status !== MatchStatus.REPORTED) {
    throw new LocalizedError({
      en: "This match can no longer be surrendered",
      es: "Esta partida ya no se puede abandonar",
    });
  }

  const opponentId = match.player1Id === userId ? match.player2Id : match.player1Id;

  await prisma.$transaction(async (tx) => {
    // reportedWinnerId/reportedById drive getPlayerMatchHistory's win/loss
    // badge and rivals record — applyEloAndConfirm itself doesn't set them
    // (see adminForceConfirmMatch below for the same fix-up), so skipping
    // this would show the winner as a loss on their own profile despite the
    // rating gain going through correctly.
    await tx.ratingMatch.update({
      where: { id: matchId },
      data: { reportedWinnerId: opponentId, reportedById: userId, reportedAt: new Date() },
    });
    await applyEloAndConfirm(tx, match, opponentId, ConfirmationMethod.SURRENDER, null);
  });
}

// Once a game's been decided or reported, the one-sided cancelMatch above
// blocks entirely — right, since a player down in the set could otherwise
// erase away from a result they don't like. But two players who *both* want
// to call it off (bad connection, one side needs to step away, etc.)
// shouldn't be stuck grinding out a set neither wants to finish just because
// a game already has a result. Same two-sided pattern as requestRematch: the
// first ask just records itself, the second (from the other player) cancels
// immediately. No cancelCount hit either way, since this isn't one side
// backing out unilaterally — both agreed.
export async function requestMutualCancel(userId: string, matchId: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }
  // Same legacy-status handling as cancelMatch above.
  if (match.status !== MatchStatus.PENDING_REPORT && match.status !== MatchStatus.REPORTED) {
    throw new LocalizedError({
      en: "This match can no longer be cancelled",
      es: "Esta partida ya no se puede cancelar",
    });
  }

  const isPlayer1 = match.player1Id === userId;
  if (isPlayer1 ? match.player1CancelRequestedAt : match.player2CancelRequestedAt) return;

  await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      await tx.ratingMatch.update({
        where: { id: matchId },
        data: isPlayer1 ? { player1CancelRequestedAt: new Date() } : { player2CancelRequestedAt: new Date() },
      });

      // Re-read within the transaction so a since-committed opponent request
      // (the common case — their click happened earlier, not concurrently)
      // is picked up even though the initial read above predates it.
      const fresh = await tx.ratingMatch.findUniqueOrThrow({ where: { id: matchId } });
      const opponentRequestedAt = isPlayer1 ? fresh.player2CancelRequestedAt : fresh.player1CancelRequestedAt;
      if (!opponentRequestedAt) return;

      await tx.ratingMatch.update({ where: { id: matchId }, data: { status: MatchStatus.CANCELLED } });
    }, TX_OPTIONS),
  );
}

// Once a set is over, either player may still want to keep chatting —
// leaving only hides that player's own view of the match; it has no effect
// on the other player's access. No status check: the Leave button is only
// ever rendered for terminal matches, so this never gets called early.
export async function leaveMatch(userId: string, matchId: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }

  const isPlayer1 = match.player1Id === userId;
  if (isPlayer1 ? match.player1LeftAt : match.player2LeftAt) return;

  // Leaving also voids any pending rematch request of mine — otherwise the
  // opponent could still "accept" it later into a match I've already walked
  // away from.
  await prisma.ratingMatch.update({
    where: { id: matchId },
    data: isPlayer1
      ? { player1LeftAt: new Date(), player1RematchRequestedAt: null }
      : { player2LeftAt: new Date(), player2RematchRequestedAt: null },
  });
}

// Once a set is over, either player may ask to play the same opponent again.
// The first ask just records itself; the second (from the other player) —
// as long as neither has left and they aren't blocked either-way — creates
// the next match immediately.
export async function requestRematch(userId: string, matchId: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }
  if (
    match.status !== MatchStatus.CONFIRMED &&
    match.status !== MatchStatus.CANCELLED &&
    match.status !== MatchStatus.EXPIRED
  ) {
    throw new LocalizedError({
      en: "This match hasn't finished yet",
      es: "Esta partida aún no termina",
    });
  }

  const isPlayer1 = match.player1Id === userId;
  if (isPlayer1 ? match.player1LeftAt : match.player2LeftAt) {
    throw new LocalizedError({
      en: "You've left this match",
      es: "Dejaste esta partida",
    });
  }
  if (isPlayer1 ? match.player1RematchRequestedAt : match.player2RematchRequestedAt) return;

  const opponentId = isPlayer1 ? match.player2Id : match.player1Id;

  await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      await tx.ratingMatch.update({
        where: { id: matchId },
        data: isPlayer1 ? { player1RematchRequestedAt: new Date() } : { player2RematchRequestedAt: new Date() },
      });

      // Re-read within the transaction so a since-committed opponent request
      // (the common case — their click happened earlier, not concurrently)
      // is picked up even though the initial read above predates it.
      const fresh = await tx.ratingMatch.findUniqueOrThrow({ where: { id: matchId } });
      const opponentRequestedAt = isPlayer1 ? fresh.player2RematchRequestedAt : fresh.player1RematchRequestedAt;
      const opponentLeftAt = isPlayer1 ? fresh.player2LeftAt : fresh.player1LeftAt;
      if (!opponentRequestedAt || opponentLeftAt) return;

      const blockedIds = await getBlockedEitherWayIds(userId);
      if (blockedIds.includes(opponentId)) return;

      // Either side could've queued for a new opponent in the meantime
      // instead of waiting on this rematch — a stale request accepted now
      // would otherwise silently create a second live match for whoever
      // already moved on (see getActiveLobbyEntry: it just shows whichever
      // match/lobby entry is newest, so that second match would yank them
      // out of the one they're actually in with no warning). Bail the same
      // way the checks above do rather than erroring, since from either
      // player's side this just means the rematch quietly isn't happening.
      const eitherAlreadyPlaying = await tx.ratingMatch.findFirst({
        where: {
          OR: [
            { player1Id: match.player1Id },
            { player2Id: match.player1Id },
            { player1Id: match.player2Id },
            { player2Id: match.player2Id },
          ],
          status: { in: [MatchStatus.PENDING_REPORT, MatchStatus.REPORTED] },
        },
      });
      if (eitherAlreadyPlaying) return;

      // The ended-match card shows both "Find Match" and the rematch button,
      // so either side can requeue (creating a live WAITING entry) and still
      // accept a rematch. A rematch created then would leave that WAITING
      // entry in the pairing pool, and the sweep/poll could pair it into a
      // second live match on top of the rematch — the same double-booking as
      // the queue race in lobby.ts, via a different path. Bail the same way
      // the eitherAlreadyPlaying check above does.
      const eitherQueued = await tx.ratingLobbyEntry.findFirst({
        where: {
          userId: { in: [match.player1Id, match.player2Id] },
          status: LobbyEntryStatus.WAITING,
          expiresAt: { gt: new Date() },
        },
      });
      if (eitherQueued) return;

      await createDirectMatch(
        tx,
        match.player1Id,
        match.player2Id,
        PairingMethod.REMATCH,
        match.player1IsPracticing,
        match.player2IsPracticing,
        match.mode,
      );
    }, TX_OPTIONS),
  );
}

// New players (few games) swing faster so their rating converges quickly. This
// is a rating-math decision, deliberately separate from the provisional
// threshold in rank-tier.ts that governs when a rating becomes public — the
// two happen to share a value today but are free to diverge.
export function kFactor(gamesPlayed: number) {
  if (gamesPlayed < 10) return 40;
  if (gamesPlayed < 30) return 32;
  return 24;
}

// Smashmate's own K, which it never published as a number — but its ladder
// moved a rating by 16 on a win between equal ratings, and by 15/17 at a
// 25-point gap, 14/18 at 50, 13/19 at 75. That is exactly what a flat K of 32
// produces through expectedScore above, so the "every 25 points of gap shifts
// the swing by one" rule players remember is the shape of plain Elo rather
// than a step table. Flat is the point: a brand-new account and a veteran move
// by the same amount, which is what made a Smashmate rating legible at a
// glance (see smashmateDelta, and the lack of a provisional tier there).
export const SMASHMATE_K_FACTOR = 32;

export function expectedScore(ratingSelf: number, ratingOpp: number) {
  return 1 / (1 + 10 ** ((ratingOpp - ratingSelf) / 400));
}

// A big enough rating gap pushes expectedScore toward 0 or 1, so an upset
// (the massive underdog wins, or the heavy favorite loses) swings close to
// the full kFactor regardless of how lopsided the gap actually was — capped
// here so no single set can move a rating by more than this no matter how
// wide the gap or how few games either side has played. Smashmate capped a
// single set at 30 too, so this is shared by both.
export const MAX_RATING_DELTA = 30;

// Every rated set has to show a result. A win against a much lower-rated
// opponent — or a loss to a much higher-rated one — computes to less than half
// a point, and the rating players actually see is rounded (see formatRating),
// so the set reported a change of 0 and read as broken even though the math was
// right. 213 confirmed sides were in that state on 2026-11-02. Both sides now
// move by at least this much, in the direction the result implies. Smashmate
// floored a win at 1 the same way; the losing side used to be "left exactly as
// computed", which is what produced the zeros.
export const MIN_RATING_DELTA = 1;

// The floor applied to a rating that has already been computed, whatever
// produced it. Glicko-2 needs it in this shape rather than on a delta, because
// its update is not expressed as one — so the rule lives here once instead of
// being restated per algorithm.
function withMinimumMove(before: number, after: number, won: boolean): number {
  return won ? Math.max(after, before + MIN_RATING_DELTA) : Math.min(after, before - MIN_RATING_DELTA);
}

function clampDelta(raw: number, score: 0 | 1 | number): number {
  const clamped = Math.max(-MAX_RATING_DELTA, Math.min(MAX_RATING_DELTA, raw));
  // score is always exactly 1 (win) or 0 (loss), never a draw.
  return score === 1 ? Math.max(MIN_RATING_DELTA, clamped) : Math.min(-MIN_RATING_DELTA, clamped);
}

export function eloDelta(games: number, score: number, expected: number): number {
  return clampDelta(kFactor(games) * (score - expected), score);
}

// No `games` parameter, and that is the whole difference from eloDelta: a
// Smashmate rating swung by the same amount on set 1 as on set 400.
export function smashmateDelta(score: number, expected: number): number {
  return clampDelta(SMASHMATE_K_FACTOR * (score - expected), score);
}

// A player's full rating state at one moment: the number shown everywhere
// (`rating`) plus the two extra parameters Glicko-2 needs but Elo does not
// (rating deviation and volatility). Elo seasons carry rd/volatility through
// untouched, so this is a superset that both algorithms can live in.
export type RatingState = { rating: number; rd: number; volatility: number };

// The confirmed matches that precede one match in a run, oldest first. Their
// counts of wins/losses decide the decay schedule for the next result (see
// rematch-chain.ts). The chain deliberately carries no baseline state: the
// *price* each weight scales is taken from the live rating, so a chain is
// damped by RD shrinkage and the widening gap as the pair plays on.
export type RematchChain = {
  prior: { p1Won: boolean }[];
};

// The one place a season's algorithm is dispatched on. Elo keeps its existing
// rounding (ratings stay whole numbers there, exactly as before); Glicko-2
// keeps full precision — the caller decides how to present it.
//
// `chain` is set when this match continues a run against the same opponent —
// any pairing method, so long as the pair played only each other recently (see
// loadRematchChain). When present, the result is worth a fraction
// of what a full-value set against this opponent is worth *right now*: the
// schedule (1x, 0.75x, 0.5625x, … per repeated result type) comes from the
// reconstructed chain, but the price it scales is computed from the live state,
// not the chain baseline. That is what makes back-to-back sets decay — as RD
// shrinks and the rating gap widens, the base the schedule scales shrinks too.
// (Anchoring to the frozen baseline instead would keep re-paying the first
// set's price, a fresh RD-350 win, however many sets the pair grinds.)
export function nextRatingStates(
  algorithm: RatingAlgorithm,
  p1: RatingState,
  p2: RatingState,
  p1Score: 0 | 1,
  p1Games: number,
  p2Games: number,
  chain: RematchChain | null = null,
): { p1: RatingState; p2: RatingState } {
  const p1Won = p1Score === 1;

  // The normal single-match update, from the live pre-match states. Still the
  // whole result outside a chain; inside one it only supplies RD/volatility.
  let live: { p1: RatingState; p2: RatingState };
  if (algorithm === RatingAlgorithm.GLICKO2) {
    // Glicko-2 narrows a confident rating by fractions of a point against a
    // far-off opponent, so this is the algorithm the zeros actually came from.
    const next = applyGlicko2Result(p1, p2, p1Score);
    live = {
      p1: { ...next.p1, rating: withMinimumMove(p1.rating, next.p1.rating, p1Won) },
      p2: { ...next.p2, rating: withMinimumMove(p2.rating, next.p2.rating, !p1Won) },
    };
  } else {
    const expected1 = expectedScore(p1.rating, p2.rating);
    const flat = algorithm === RatingAlgorithm.SMASHMATE;
    const delta1 = flat ? smashmateDelta(p1Score, expected1) : eloDelta(p1Games, p1Score, expected1);
    const delta2 = flat ? smashmateDelta(1 - p1Score, 1 - expected1) : eloDelta(p2Games, 1 - p1Score, 1 - expected1);
    // clampDelta already floors both deltas, so this only matters if a rating
    // carried in from another algorithm is fractional — applied anyway so the
    // guarantee holds by construction rather than by that argument.
    live = {
      p1: {
        rating: withMinimumMove(p1.rating, Math.round(p1.rating + delta1), p1Won),
        rd: p1.rd,
        volatility: p1.volatility,
      },
      p2: {
        rating: withMinimumMove(p2.rating, Math.round(p2.rating + delta2), !p1Won),
        rd: p2.rd,
        volatility: p2.volatility,
      },
    };
  }

  if (!chain) return live;

  // Which occurrence of this result type this set is, from the chain rebuilt
  // out of existing rows. The schedule depends only on these counts, so it is
  // stable however the wins and losses were interleaved.
  const priorP1Wins = chain.prior.filter((game) => game.p1Won).length;
  const priorP1Losses = chain.prior.length - priorP1Wins;
  const winNumber = priorP1Wins + (p1Won ? 1 : 0);
  const lossNumber = priorP1Losses + (p1Won ? 0 : 1);
  const weight = rematchResultWeight(p1Won ? winNumber : lossNumber);

  // Price of a full-value win/loss against this opponent *now*, from the live
  // pre-match states — so a chain is also priced down by the same RD shrinkage
  // and rating-gap widening a normal set would see.
  const price = rematchBaseDeltas(algorithm, p1, p2, p1Games, p2Games);
  // p2's win is p1's loss and vice versa, so no separate tallies are needed.
  const p1Move = (p1Won ? price.p1Win : price.p1Loss) * weight;
  const p2Move = (p1Won ? price.p2Loss : price.p2Win) * weight;
  const round = algorithm === RatingAlgorithm.GLICKO2 ? (rating: number) => rating : Math.round;

  // Anchored at the live pre-match rating, so the ±MIN_RATING_DELTA floor
  // behaves exactly as it does outside a chain. (The first result of a chain —
  // weight 1 — therefore equals the normal single-match update.)
  return {
    p1: {
      rating: withMinimumMove(p1.rating, round(p1.rating + p1Move), p1Won),
      rd: live.p1.rd,
      volatility: live.p1.volatility,
    },
    p2: {
      rating: withMinimumMove(p2.rating, round(p2.rating + p2Move), !p1Won),
      rd: live.p2.rd,
      volatility: live.p2.volatility,
    },
  };
}

// What one ordinary win and one ordinary loss against this opponent are worth
// from the given states. nextRatingStates passes the live pre-match states so
// each chained set is priced at the pair's current RD and rating gap.
function rematchBaseDeltas(
  algorithm: RatingAlgorithm,
  p1: RatingState,
  p2: RatingState,
  p1Games: number,
  p2Games: number,
): { p1Win: number; p1Loss: number; p2Win: number; p2Loss: number } {
  if (algorithm === RatingAlgorithm.GLICKO2) {
    const p1Wins = applyGlicko2Result(p1, p2, 1);
    const p1Losses = applyGlicko2Result(p1, p2, 0);
    return {
      p1Win: p1Wins.p1.rating - p1.rating,
      p1Loss: p1Losses.p1.rating - p1.rating,
      p2Win: p1Losses.p2.rating - p2.rating,
      p2Loss: p1Wins.p2.rating - p2.rating,
    };
  }

  const expected1 = expectedScore(p1.rating, p2.rating);
  const delta =
    algorithm === RatingAlgorithm.SMASHMATE
      ? (_games: number, score: number, expected: number) => smashmateDelta(score, expected)
      : (games: number, score: number, expected: number) => eloDelta(games, score, expected);
  return {
    p1Win: delta(p1Games, 1, expected1),
    p1Loss: delta(p1Games, 0, expected1),
    p2Win: delta(p2Games, 1, 1 - expected1),
    p2Loss: delta(p2Games, 0, 1 - expected1),
  };
}

const rematchChainSelect = {
  reportedWinnerId: true,
} as const;

// Reconstructs the chain a match continues from the pair's other confirmed
// matches within REMATCH_CHAIN_WINDOW_MS of `now`, on the same mode and season.
// Only recency bounds a run — the pair need not have played consecutively, so an
// opponent either of them faced in between doesn't reset it. Any pairing method
// counts: a queue or manual match continues a run exactly like one created by
// the rematch button, so requeueing the same opponent is damped too. Reading
// existing rows (rather than an id stored at creation) keeps cancelled/expired
// matches out for free — they were never CONFIRMED, so they never count as
// results.
async function loadRematchChain(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string; mode: MatchMode; seasonId: string | null },
  now: Date,
): Promise<RematchChain | null> {
  const cutoff = new Date(now.getTime() - REMATCH_CHAIN_WINDOW_MS);

  const prior = await tx.ratingMatch.findMany({
    where: {
      id: { not: match.id },
      status: MatchStatus.CONFIRMED,
      // `gt` excludes a null confirmedAt as well as anything before the window.
      confirmedAt: { gt: cutoff },
      // Per mode: standard and randitto are independently rated ladders.
      mode: match.mode,
      // A season rollover resets every rating, so a run can't cross one.
      seasonId: match.seasonId,
      // A confirmed set always has a winner; skip any row that somehow doesn't
      // rather than count it as a loss for player 1.
      reportedWinnerId: { not: null },
      OR: [
        { player1Id: match.player1Id, player2Id: match.player2Id },
        { player1Id: match.player2Id, player2Id: match.player1Id },
      ],
    },
    select: rematchChainSelect,
  });

  if (prior.length === 0) return null;

  return {
    prior: prior.map((m) => ({ p1Won: m.reportedWinnerId === match.player1Id })),
  };
}

// When this player last completed a rated match in the given pool, or null if
// they never have this season. Only CONFIRMED matches count — a cancelled or
// disputed one never moved a rating, so it must not reset the inactivity clock.
// The match being confirmed right now is excluded explicitly (its own status is
// still pre-confirm at this point, but the guard keeps that from mattering).
async function lastRatedAt(
  tx: Prisma.TransactionClient,
  userId: string,
  track: RatingTrack,
  excludeMatchId: string,
): Promise<Date | null> {
  // Each track ages on its own clock: a randitto set says nothing about how
  // stale the main rating is, and vice versa. Randitto is decided by the
  // match's mode, the other two by this side's practising flag on a standard
  // one.
  const scope: Prisma.RatingMatchWhereInput =
    track === "randitto"
      ? { mode: MatchMode.RANDITTO, OR: [{ player1Id: userId }, { player2Id: userId }] }
      : {
          mode: MatchMode.STANDARD,
          OR: [
            { player1Id: userId, player1IsPracticing: track === "practice" },
            { player2Id: userId, player2IsPracticing: track === "practice" },
          ],
        };
  const row = await tx.ratingMatch.findFirst({
    where: {
      id: { not: excludeMatchId },
      status: MatchStatus.CONFIRMED,
      confirmedAt: { not: null },
      ...scope,
    },
    orderBy: { confirmedAt: "desc" },
    select: { confirmedAt: true },
  });
  return row?.confirmedAt ?? null;
}

// Rolls a Glicko-2 state forward for time spent not playing before it's handed
// to nextRatingStates — the one place time-since-last-match feeds the rating
// math (see applyGlicko2Inactivity). Without it RD would sit frozen between
// matches, since a Glicko-2 update only ever runs at confirm time.
async function ageForGlicko2Inactivity(
  tx: Prisma.TransactionClient,
  userId: string,
  track: RatingTrack,
  excludeMatchId: string,
  state: RatingState,
  seasonStartsAt: Date | null,
  now: Date,
): Promise<RatingState> {
  // The clock restarts at the season's start, not the player's last-ever match:
  // a rollover resets everyone's RD to maximum uncertainty, so a match from a
  // previous season says nothing about how stale this season's rating is (and
  // would otherwise over-age someone who simply sat out last season).
  const lastMatchAt = await lastRatedAt(tx, userId, track, excludeMatchId);
  const from = seasonStartsAt && (!lastMatchAt || seasonStartsAt > lastMatchAt) ? seasonStartsAt : lastMatchAt;
  if (!from) return state;
  const periods = glicko2InactivityPeriods(now.getTime() - from.getTime());
  return periods === 0 ? state : applyGlicko2Inactivity(state, periods);
}

// Applies the Elo update, marks the match CONFIRMED, and records rating history.
// Shared by self-confirmation (both players agree) and the cron finalizer's
// auto-timeout path (only one player reported before the match expired).
export async function applyEloAndConfirm(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string },
  winnerId: string,
  confirmationMethod: ConfirmationMethod,
  secondReport: { winnerId: string; reporterId: string } | null,
) {
  // Sequential, not Promise.all: tx pins these to a single reserved
  // connection, so concurrent queries on it just queue behind each other
  // anyway — and pg deprecated overlapping query() calls on one client.
  const p1 = await tx.user.findUniqueOrThrow({ where: { id: match.player1Id } });
  const p2 = await tx.user.findUniqueOrThrow({ where: { id: match.player2Id } });
  const season = await tx.season.findFirst({ where: { endsAt: null }, orderBy: { startsAt: "desc" } });
  const matchRow = await tx.ratingMatch.findUniqueOrThrow({
    where: { id: match.id },
    select: {
      createdAt: true,
      player1IsPracticing: true,
      player2IsPracticing: true,
      mode: true,
    },
  });
  // Stamped at confirm time (not creation), since that's when the result
  // actually counts — falls back to creating Season 1 if none exists yet.
  const seasonId =
    season?.id ?? (await tx.season.create({ data: { name: "Season 1", algorithm: NEXT_SEASON_ALGORITHM } })).id;
  // Which math this match is rated with (see nextRatingStates). A season with
  // no algorithm can only be one that predates the column — treat it as Elo,
  // exactly the behavior such a season already had.
  const algorithm = season?.algorithm ?? RatingAlgorithm.ELO;

  // A side that queued isPracticing reads from and writes to its separate
  // practice track instead of rating/gamesPlayed — independently per side,
  // since a practicing player can face a normal opponent. Both pools are the
  // same 1500-baseline scale, so comparing one side's practiceRating against
  // the other's main rating is valid math, not a units mismatch. Same split
  // applies to the Glicko-2 rd/volatility parameters.
  const p1Track = trackFor(matchRow.mode, matchRow.player1IsPracticing);
  const p2Track = trackFor(matchRow.mode, matchRow.player2IsPracticing);
  const p1Columns = readTrack(p1, p1Track);
  const p2Columns = readTrack(p2, p2Track);
  let p1State: RatingState = {
    rating: p1Columns.rating,
    rd: p1Columns.ratingDeviation,
    volatility: p1Columns.ratingVolatility,
  };
  let p2State: RatingState = {
    rating: p2Columns.rating,
    rd: p2Columns.ratingDeviation,
    volatility: p2Columns.ratingVolatility,
  };
  const p1Games = p1Columns.gamesPlayed;
  const p2Games = p2Columns.gamesPlayed;

  const now = new Date();
  if (algorithm === RatingAlgorithm.GLICKO2) {
    p1State = await ageForGlicko2Inactivity(tx, p1.id, p1Track, match.id, p1State, season?.startsAt ?? null, now);
    p2State = await ageForGlicko2Inactivity(tx, p2.id, p2Track, match.id, p2State, season?.startsAt ?? null, now);
  }

  const p1Won = winnerId === p1.id;
  // Consecutive recent matches against the same opponent form a chain; see
  // nextRatingStates/loadRematchChain for how that reshapes the rating. Any
  // match — rematch button, queue, or manual — can continue a run, so long as
  // the pair played only each other within REMATCH_CHAIN_WINDOW_MS. A run
  // broken by another opponent (or by the window) comes back null and is rated
  // exactly as before.
  const chain = await loadRematchChain(
    tx,
    {
      id: match.id,
      player1Id: match.player1Id,
      player2Id: match.player2Id,
      mode: matchRow.mode,
      seasonId,
    },
    now,
  );
  const { p1: p1Next, p2: p2Next } = nextRatingStates(
    algorithm,
    p1State,
    p2State,
    p1Won ? 1 : 0,
    p1Games,
    p2Games,
    chain,
  );

  await tx.ratingMatch.update({
    where: { id: match.id },
    data: {
      status: MatchStatus.CONFIRMED,
      ...(secondReport && {
        secondReportWinnerId: secondReport.winnerId,
        secondReportById: secondReport.reporterId,
        secondReportAt: now,
      }),
      confirmedAt: now,
      confirmationMethod,
      seasonId,
      player1RatingBefore: p1State.rating,
      player1RatingAfter: p1Next.rating,
      player1RdBefore: p1State.rd,
      player1RdAfter: p1Next.rd,
      player1VolatilityBefore: p1State.volatility,
      player1VolatilityAfter: p1Next.volatility,
      player2RatingBefore: p2State.rating,
      player2RatingAfter: p2Next.rating,
      player2RdBefore: p2State.rd,
      player2RdAfter: p2Next.rd,
      player2VolatilityBefore: p2State.volatility,
      player2VolatilityAfter: p2Next.volatility,
    },
  });

  await tx.user.update({ where: { id: p1.id }, data: writeTrack(p1Track, p1Next) });
  await tx.user.update({ where: { id: p2.id }, data: writeTrack(p2Track, p2Next) });

  // RatingHistory backs the main "rating over time" chart and peak-rating
  // stat, so only the main track writes to it — a practice or randitto
  // number in there would read as the player's ladder rating having moved.
  const historyRows = [
    ...(!isMainTrack(p1Track)
      ? []
      : [
          {
            userId: p1.id,
            matchId: match.id,
            ratingBefore: p1State.rating,
            ratingAfter: p1Next.rating,
            delta: p1Next.rating - p1State.rating,
          },
        ]),
    ...(!isMainTrack(p2Track)
      ? []
      : [
          {
            userId: p2.id,
            matchId: match.id,
            ratingBefore: p2State.rating,
            ratingAfter: p2Next.rating,
            delta: p2Next.rating - p2State.rating,
          },
        ]),
  ];
  if (historyRows.length > 0) {
    await tx.ratingHistory.createMany({ data: historyRows });
  }

  // Refreshes mainCharacter/secondaryCharacters from actual play — see
  // recomputeCharacterUsage. Runs on every confirm, practicing or not
  // (getCharacterUsage itself already excludes practicing games, so this
  // is a correct no-op on a practice-only confirm).
  await recomputeCharacterUsage(p1.id, tx);
  await recomputeCharacterUsage(p2.id, tx);

  // Discord tier-role sync + rank-up announcement — real network calls, so
  // deferred via after() to run once this transaction has actually
  // committed, never awaited inline here. Practicing sides are skipped:
  // practiceRating/practiceGamesPlayed never move the tier shown anywhere
  // (see the practice-rating comment above), so there's nothing to sync —
  // and the same goes for randitto, which has its own ladder and no tiers.
  // computeTierChange itself is pure/cheap — fine to call before the
  // transaction has committed, only the Discord side needs to wait.
  if (isMainTrack(p1Track)) {
    deferTierChange(
      computeTierChange(p1.id, p1.discordId, p1.username, match.id, p1State.rating, p1Next.rating, p1Games),
    );
  }
  if (isMainTrack(p2Track)) {
    deferTierChange(
      computeTierChange(p2.id, p2.discordId, p2.username, match.id, p2State.rating, p2Next.rating, p2Games),
    );
  }

  // Gold-exclusive post-match sign-off (see postMatchMessage on User) —
  // auto-posted as this player's own match comment, landing in the same
  // chat log both sides already see. Posted regardless of practicing status
  // on either side; it's a cosmetic sign-off, not tied to rating.
  const signOffs = [p1, p2]
    .filter((p) => p.postMatchMessage && isEffectiveGoldSupporter(p))
    .map((p) => ({ matchId: match.id, authorId: p.id, body: p.postMatchMessage! }));
  if (signOffs.length > 0) {
    await tx.matchComment.createMany({ data: signOffs });
  }

  // Records which side(s) were live on Twitch or YouTube as the set finished,
  // so the profile's match history can offer the replay once the broadcast is
  // available. Deferred past this transaction via after() (it's a network
  // check) and best-effort there — a failure just means no replay link, never a
  // failed confirm. p1/p2 are full User rows, so their stream fields are here.
  deferMatchStreamCapture(match.id, [
    {
      id: p1.id,
      twitchUserId: p1.twitchUserId,
      twitchLogin: p1.twitchUsername,
      youtubeUserId: p1.youtubeUserId,
    },
    {
      id: p2.id,
      twitchUserId: p2.twitchUserId,
      twitchLogin: p2.twitchUsername,
      youtubeUserId: p2.youtubeUserId,
    },
  ]);
}

// Only reachable while `match` is still each player's most recent CONFIRMED
// match (enforced by callers) — recomputes the rating from the SAME pre-match
// state the original confirmation used (player{1,2}RatingBefore, plus the
// Glicko-2 rd/volatility snapshots for a GLICKO2 season), just with the winner
// swapped, then overwrites in place. Never touches gamesPlayed (this isn't a
// new game) and never revisits any other match, so it can't disturb a later
// match that already built on this one's result.
export async function applyCorrection(
  tx: Prisma.TransactionClient,
  match: {
    id: string;
    player1Id: string;
    player2Id: string;
    seasonId: string | null;
    mode: MatchMode;
    // Set at confirmation; the chain window for a correction is measured from
    // the original confirm, not from when the correction runs.
    confirmedAt?: Date | null;
    player1IsPracticing: boolean;
    player2IsPracticing: boolean;
    player1RatingBefore: number | null;
    player2RatingBefore: number | null;
    player1RdBefore: number | null;
    player2RdBefore: number | null;
    player1VolatilityBefore: number | null;
    player2VolatilityBefore: number | null;
  },
  winnerId: string,
) {
  const p1 = await tx.user.findUniqueOrThrow({ where: { id: match.player1Id } });
  const p2 = await tx.user.findUniqueOrThrow({ where: { id: match.player2Id } });
  // The match's own season decides the math. isMostRecentConfirmedMatch
  // already guarantees it's the active season, so this reads the algorithm off
  // the row rather than doing a second active-season lookup.
  const seasonAlgorithm = match.seasonId
    ? (await tx.season.findUnique({ where: { id: match.seasonId }, select: { algorithm: true } }))?.algorithm
    : null;
  const algorithm = seasonAlgorithm ?? RatingAlgorithm.ELO;

  // Each side is corrected on the track it played on, same as the original
  // confirmation wrote it (see the comment in applyEloAndConfirm).
  const p1Track = trackFor(match.mode, match.player1IsPracticing);
  const p2Track = trackFor(match.mode, match.player2IsPracticing);
  const p1Columns = readTrack(p1, p1Track);
  const p2Columns = readTrack(p2, p2Track);

  // gamesPlayed already carries this match's own +1 from the original
  // confirmation — subtract it back out to match the kFactor tier the
  // original calculation used.
  const p1GamesBefore = Math.max(0, p1Columns.gamesPlayed - 1);
  const p2GamesBefore = Math.max(0, p2Columns.gamesPlayed - 1);

  // Full pre-match state as recorded at confirmation. For Glicko-2 this is the
  // only way back to an exact recompute — a plain rating delta doesn't capture
  // how RD/volatility moved. Falls back to the live values for a row with no
  // snapshots (any match confirmed before those columns existed).
  const p1Before: RatingState = {
    rating: match.player1RatingBefore ?? p1Columns.rating,
    rd: match.player1RdBefore ?? p1Columns.ratingDeviation,
    volatility: match.player1VolatilityBefore ?? p1Columns.ratingVolatility,
  };
  const p2Before: RatingState = {
    rating: match.player2RatingBefore ?? p2Columns.rating,
    rd: match.player2RdBefore ?? p2Columns.ratingDeviation,
    volatility: match.player2VolatilityBefore ?? p2Columns.ratingVolatility,
  };

  const p1Won = winnerId === p1.id;
  // A correction replays the same chain the original confirmation used, so the
  // weighted result stays consistent instead of reverting to the unweighted
  // single-match delta.
  const chain = await loadRematchChain(
    tx,
    {
      id: match.id,
      player1Id: match.player1Id,
      player2Id: match.player2Id,
      mode: match.mode,
      seasonId: match.seasonId,
    },
    // Replay the chain as of the ORIGINAL confirmation, not now: a correction
    // can happen hours later, so the current time would age out results the
    // original rating actually used.
    match.confirmedAt ?? new Date(),
  );
  const { p1: p1Next, p2: p2Next } = nextRatingStates(
    algorithm,
    p1Before,
    p2Before,
    p1Won ? 1 : 0,
    p1GamesBefore,
    p2GamesBefore,
    chain,
  );

  await tx.ratingMatch.update({
    where: { id: match.id },
    data: {
      reportedWinnerId: winnerId,
      secondReportWinnerId: winnerId,
      confirmationMethod: ConfirmationMethod.CORRECTED,
      player1RatingAfter: p1Next.rating,
      player2RatingAfter: p2Next.rating,
      player1RdAfter: p1Next.rd,
      player1VolatilityAfter: p1Next.volatility,
      player2RdAfter: p2Next.rd,
      player2VolatilityAfter: p2Next.volatility,
      correctionWinnerId: null,
      correctionReportedById: null,
      correctionReportedAt: null,
      correctionSecondWinnerId: null,
      correctionSecondReportedById: null,
      correctionSecondReportedAt: null,
      correctionDisputed: false,
    },
  });

  // "keep": a correction replaces this match's own result, it isn't a new
  // game, so neither track's set counter moves.
  await tx.user.update({ where: { id: p1.id }, data: writeTrack(p1Track, p1Next, "keep") });
  await tx.user.update({ where: { id: p2.id }, data: writeTrack(p2Track, p2Next, "keep") });

  // Only the main track feeds the rating chart — see applyEloAndConfirm.
  // A correction that lands on the result already standing moves nobody, and
  // a ±0 row would read as a rated set that didn't count — so it writes none.
  const correctionRows = [
    ...(isMainTrack(p1Track)
      ? [
          {
            userId: p1.id,
            matchId: match.id,
            ratingBefore: p1Columns.rating,
            ratingAfter: p1Next.rating,
            delta: p1Next.rating - p1Columns.rating,
          },
        ]
      : []),
    ...(isMainTrack(p2Track)
      ? [
          {
            userId: p2.id,
            matchId: match.id,
            ratingBefore: p2Columns.rating,
            ratingAfter: p2Next.rating,
            delta: p2Next.rating - p2Columns.rating,
          },
        ]
      : []),
  ].filter((row) => row.delta !== 0);
  if (correctionRows.length > 0) {
    await tx.ratingHistory.createMany({ data: correctionRows });
  }
}

// A CONFIRMED match is only correctable while it's still each side's most
// recent CONFIRMED result — otherwise reversing and reapplying Elo here
// would need to ripple through every later match that already built on this
// one's rating change, which nothing in this codebase attempts. Also
// requires the match's season to still be the active one: ending a season
// hard-resets every User's rating/gamesPlayed (see endActiveSeasonAndStartNext),
// so a match from an already-ended season has nothing live left to reverse
// against — reapplying Elo from its stored before-ratings would silently
// corrupt whatever the new season already built up.
export async function isMostRecentConfirmedMatch(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string; confirmedAt: Date | null; seasonId: string | null },
) {
  if (!match.confirmedAt) return false;
  const newer = await tx.ratingMatch.findFirst({
    where: {
      id: { not: match.id },
      status: MatchStatus.CONFIRMED,
      confirmedAt: { gt: match.confirmedAt },
      OR: [
        { player1Id: match.player1Id },
        { player2Id: match.player1Id },
        { player1Id: match.player2Id },
        { player2Id: match.player2Id },
      ],
    },
  });
  const activeSeason = await tx.season.findFirst({ where: { endsAt: null }, orderBy: { startsAt: "desc" } });
  return newer === null && match.seasonId !== null && match.seasonId === activeSeason?.id;
}

// Same both-must-agree shape as the original report/secondReport flow, just
// usable after CONFIRMED: the first correction request just records itself
// and waits. The second (from the other participant) either matches — Elo
// gets reversed and reapplied immediately, same as a normal auto-confirm —
// or doesn't, in which case both claims are kept and correctionDisputed
// flags it for a mod (see resolveMatchCorrection).
export async function requestResultCorrection(userId: string, matchId: string, winnerId: string) {
  return prisma.$transaction(async (tx) => {
    const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
    if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
    if (match.player1Id !== userId && match.player2Id !== userId) {
      throw new LocalizedError({
        en: "Not a participant in this match",
        es: "No participas en esta partida",
      });
    }
    if (match.status !== MatchStatus.CONFIRMED) {
      throw new LocalizedError({
        en: "Only a confirmed match's result can be corrected",
        es: "Solo se puede corregir el resultado de una partida confirmada",
      });
    }
    if (match.correctionDisputed) {
      throw new LocalizedError({
        en: "This match's correction is already disputed and awaiting a mod",
        es: "La corrección de esta partida ya está en disputa y espera a un moderador",
      });
    }
    await assertCorrectable(tx, match, winnerId);

    if (!match.correctionReportedById || match.correctionReportedById === userId) {
      // First request, or this same player revising their own pending one.
      await tx.ratingMatch.update({
        where: { id: matchId },
        data: { correctionWinnerId: winnerId, correctionReportedById: userId, correctionReportedAt: new Date() },
      });
      return { applied: false };
    }

    if (winnerId === match.correctionWinnerId) {
      await applyCorrection(tx, match, winnerId);
      return { applied: true };
    }

    await tx.ratingMatch.update({
      where: { id: matchId },
      data: {
        correctionSecondWinnerId: winnerId,
        correctionSecondReportedById: userId,
        correctionSecondReportedAt: new Date(),
        correctionDisputed: true,
      },
    });
    return { applied: false, disputed: true };
  });
}

async function assertCorrectable(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string; confirmedAt: Date | null; seasonId: string | null },
  winnerId: string,
) {
  if (winnerId !== match.player1Id && winnerId !== match.player2Id) {
    throw new LocalizedError({
      en: "Winner must be one of the two players",
      es: "El ganador debe ser uno de los dos jugadores",
    });
  }
  if (!(await isMostRecentConfirmedMatch(tx, match))) {
    throw new LocalizedError({
      en: "Can't change this match — either a newer match has been confirmed since, or the season has ended.",
      es: "No se puede cambiar esta partida — o se confirmó una más reciente, o la temporada terminó.",
    });
  }
}

// Mod-only path for a disputed correction (the two sides' correction
// requests disagreed) — same isMostRecentConfirmedMatch guard, since time
// can still pass while it sits in the mod queue.
export async function resolveMatchCorrection(matchId: string, winnerId: string) {
  await prisma.$transaction(async (tx) => {
    const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
    if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
    if (!match.correctionDisputed)
      throw new LocalizedError({
        en: "This match has no disputed correction",
        es: "Esta partida no tiene una corrección en disputa",
      });
    await assertCorrectable(tx, match, winnerId);
    await applyCorrection(tx, match, winnerId);
  });
}

// Unconditional mod override — unlike resolveMatchCorrection, doesn't
// require correctionDisputed or either player to have requested anything.
// Same Elo-safety guard applies regardless of who's asking: reversing and
// reapplying only stays correct while this is still the most recent
// CONFIRMED match for both players in an still-active season.
export async function adminOverrideMatchResult(matchId: string, winnerId: string) {
  await prisma.$transaction(async (tx) => {
    const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
    if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
    if (match.status !== MatchStatus.CONFIRMED) {
      throw new LocalizedError({
        en: "Only a confirmed match's result can be changed this way",
        es: "Solo se puede cambiar así el resultado de una partida confirmada",
      });
    }
    await assertCorrectable(tx, match, winnerId);
    await applyCorrection(tx, match, winnerId);
  });
}

// Escape hatch for a CONFIRMED match that fails assertCorrectable's recency
// check — i.e. one or both players have already had a newer match confirmed
// since, so a full reverse-and-reapply (applyCorrection) can't run without
// rippling through every match built on top of this one's rating change,
// which nothing here attempts. Instead of a true replay, this applies a
// one-time relative adjustment: this match's original rating delta for each
// player (from its own stored before/after) gets negated twice — once to
// undo it, once more to apply the opposite outcome — and that combined
// delta is applied against each player's CURRENT rating rather than
// overwriting it outright. This is an approximation (doesn't correct the
// K-factor tier or expected-score baseline any match since would have used
// under the corrected history) but is deliberately simple, and never
// discards rating progress from matches since the way a naive replay of
// applyCorrection's stored before/after would.
export async function adminCorrectOldMatchResult(matchId: string, winnerId: string) {
  await prisma.$transaction(async (tx) => {
    const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
    if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
    if (match.status !== MatchStatus.CONFIRMED) {
      throw new LocalizedError({
        en: "Only a confirmed match's result can be corrected",
        es: "Solo se puede corregir el resultado de una partida confirmada",
      });
    }
    if (winnerId !== match.player1Id && winnerId !== match.player2Id) {
      throw new LocalizedError({
        en: "Winner must be one of the two players",
        es: "El ganador debe ser uno de los dos jugadores",
      });
    }
    if (winnerId === match.reportedWinnerId) {
      throw new LocalizedError({
        en: "This match already has that winner recorded",
        es: "Esta partida ya tiene ese ganador registrado",
      });
    }
    if (
      match.player1RatingBefore === null ||
      match.player1RatingAfter === null ||
      match.player2RatingBefore === null ||
      match.player2RatingAfter === null
    ) {
      throw new LocalizedError({
        en: "This match has no recorded rating change to reverse",
        es: "Esta partida no tiene un cambio de clasificación registrado que revertir",
      });
    }

    const p1OriginalDelta = match.player1RatingAfter - match.player1RatingBefore;
    const p2OriginalDelta = match.player2RatingAfter - match.player2RatingBefore;

    const [p1, p2] = await Promise.all([
      tx.user.findUniqueOrThrow({ where: { id: match.player1Id } }),
      tx.user.findUniqueOrThrow({ where: { id: match.player2Id } }),
    ]);
    // The original delta moved whichever track each side played on, so the
    // doubled reversal has to come off that same one — see adminCancelMatch.
    const p1Track = trackFor(match.mode, match.player1IsPracticing);
    const p2Track = trackFor(match.mode, match.player2IsPracticing);
    const p1Current = readTrack(p1, p1Track).rating;
    const p2Current = readTrack(p2, p2Track).rating;
    const p1NewRating = Math.round(p1Current - 2 * p1OriginalDelta);
    const p2NewRating = Math.round(p2Current - 2 * p2OriginalDelta);

    await tx.ratingMatch.update({
      where: { id: matchId },
      data: {
        reportedWinnerId: winnerId,
        secondReportWinnerId: winnerId,
        confirmationMethod: ConfirmationMethod.CORRECTED,
        // Keep this match's own before/after snapshot consistent with the
        // flipped winner — getPlayerMatchHistory (and other readers) show
        // these columns directly, not the RatingHistory rows below, so
        // leaving them at their pre-correction values would display a
        // winner next to a rating line that still reflects them losing.
        player1RatingBefore: p1Current,
        player1RatingAfter: p1NewRating,
        player2RatingBefore: p2Current,
        player2RatingAfter: p2NewRating,
      },
    });
    // Keeps the per-game log consistent with the new overall winner — every
    // game's recorded winner flips to the other player, same as reversing
    // the outcome of each individual game this set was made of. IDs are
    // snapshotted before either write so the two updateManys below don't
    // see (and re-flip) rows the other one just touched.
    const games = await tx.matchGame.findMany({
      where: { matchId, winnerId: { in: [match.player1Id, match.player2Id] } },
      select: { id: true, winnerId: true },
    });
    const p1WonGameIds = games.filter((g) => g.winnerId === match.player1Id).map((g) => g.id);
    const p2WonGameIds = games.filter((g) => g.winnerId === match.player2Id).map((g) => g.id);
    await tx.matchGame.updateMany({
      where: { id: { in: p1WonGameIds } },
      data: { winnerId: match.player2Id },
    });
    await tx.matchGame.updateMany({
      where: { id: { in: p2WonGameIds } },
      data: { winnerId: match.player1Id },
    });

    // "keep": flipping a result is not a new game for either side.
    await tx.user.update({ where: { id: p1.id }, data: writeTrack(p1Track, { rating: p1NewRating }, "keep") });
    await tx.user.update({ where: { id: p2.id }, data: writeTrack(p2Track, { rating: p2NewRating }, "keep") });

    // Only the main track feeds the rating chart — see applyEloAndConfirm.
    const correctionRows = [
      ...(isMainTrack(p1Track)
        ? [
            {
              userId: p1.id,
              matchId: match.id,
              ratingBefore: p1Current,
              ratingAfter: p1NewRating,
              delta: p1NewRating - p1Current,
            },
          ]
        : []),
      ...(isMainTrack(p2Track)
        ? [
            {
              userId: p2.id,
              matchId: match.id,
              ratingBefore: p2Current,
              ratingAfter: p2NewRating,
              delta: p2NewRating - p2Current,
            },
          ]
        : []),
    ];
    if (correctionRows.length > 0) {
      await tx.ratingHistory.createMany({ data: correctionRows });
    }
  });
}

// Escape hatch for the common "purgatory" case: a set actually finished but
// nobody ever clicked through the site's per-game report flow (or only one
// side did and the other ghosted entirely), so no "hanging report" exists
// for the 24h cron to auto-confirm — the match just sits there, or expires
// with no rating impact for either side. A mod can pick the winner directly
// and close it out, independent of whatever (if any) game data exists.
// Deliberately doesn't touch MatchGame rows — this is about the set result,
// not reconstructing exactly how each game went.
export async function adminForceConfirmMatch(matchId: string, winnerId: string) {
  await prisma.$transaction(async (tx) => {
    const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
    if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
    if (match.status === MatchStatus.CONFIRMED || match.status === MatchStatus.CANCELLED) {
      throw new LocalizedError({
        en: "This match is already closed out",
        es: "Esta partida ya está cerrada",
      });
    }
    if (winnerId !== match.player1Id && winnerId !== match.player2Id) {
      throw new LocalizedError({
        en: "Winner must be one of the two players",
        es: "El ganador debe ser uno de los dos jugadores",
      });
    }
    // reportedWinnerId is what getPlayerMatchHistory's win/loss badge and
    // rivals record key off — applyEloAndConfirm itself doesn't set it
    // (every other caller sets it first), so leaving this out silently
    // showed the winner as a loss on their own profile despite the rating
    // gain going through correctly.
    await tx.ratingMatch.update({
      where: { id: matchId },
      data: { reportedWinnerId: winnerId, reportedById: winnerId, reportedAt: new Date() },
    });
    await applyEloAndConfirm(tx, match, winnerId, ConfirmationMethod.ADMIN_RESOLVED, null);
  });
}

export async function listDisputedCorrections() {
  return prisma.ratingMatch.findMany({
    where: { correctionDisputed: true },
    orderBy: { correctionSecondReportedAt: "desc" },
    include: matchWithPlayers,
  });
}

/**
 * Whether a CANCELLED match can still be turned into a result.
 *
 * Only if neither player has had a rated match since. Every rating after this
 * point was computed from numbers that did not include this set, so inserting
 * it later would need the whole forward chain recomputed — which nothing here
 * does, and which the rest of the admin surface avoids by only ever touching a
 * player's most recent match (see isMostRecentConfirmedMatch). This keeps the
 * same promise for a different starting state: a cancel is reversible right up
 * until either player queues again, and not after.
 *
 * Also requires the set to belong to the season that is running now. A season
 * stamps matches at confirm time, so a cancelled set from a finished season
 * would otherwise be confirmed into the current one and rate players for
 * games they played under different numbers.
 */
export async function cancelledMatchIsConvertible(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string; status: MatchStatus; createdAt: Date },
): Promise<boolean> {
  if (match.status !== MatchStatus.CANCELLED) return false;
  const activeSeason = await tx.season.findFirst({ where: { endsAt: null }, orderBy: { startsAt: "desc" } });
  if (!activeSeason || match.createdAt < activeSeason.startsAt) return false;
  const newer = await tx.ratingMatch.findFirst({
    where: {
      id: { not: match.id },
      status: MatchStatus.CONFIRMED,
      confirmedAt: { gte: match.createdAt },
      OR: [
        { player1Id: match.player1Id },
        { player2Id: match.player1Id },
        { player1Id: match.player2Id },
        { player2Id: match.player2Id },
      ],
    },
    select: { id: true },
  });
  return newer === null;
}

/**
 * Turns a cancelled set into a win, for the case a mod can actually vouch
 * for: the opponent left and the reporter hit cancel instead of reporting it.
 *
 * This is the one gap the rest of the admin surface left open —
 * adminForceConfirmMatch refuses a CANCELLED match outright, so until now
 * every one of these had to be done by hand against the database, and the
 * owner was the only person who could. Mods have the context; they just had
 * no button.
 *
 * Rating, deviation, volatility, games played, the history row, the season
 * standing and the streaks all come from applyEloAndConfirm, the same path a
 * normal confirmation takes — doing any of it in SQL is how a match ends up
 * rated correctly but still showing as a loss on the winner's own profile
 * (see the reportedWinnerId note in adminForceConfirmMatch).
 */
export async function adminConfirmCancelledMatch(matchId: string, winnerId: string) {
  await prisma.$transaction(async (tx) => {
    const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
    if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
    if (match.status !== MatchStatus.CANCELLED) {
      throw new LocalizedError({
        en: "This match was not cancelled",
        es: "Esta partida no fue cancelada",
      });
    }
    if (winnerId !== match.player1Id && winnerId !== match.player2Id) {
      throw new LocalizedError({
        en: "Winner must be one of the two players",
        es: "El ganador debe ser uno de los dos jugadores",
      });
    }
    // Re-checked inside the transaction, not just when the page was drawn:
    // the window closes the moment either player's next set confirms, and a
    // mod can be looking at a list that went stale while they read it.
    if (!(await cancelledMatchIsConvertible(tx, match))) {
      throw new LocalizedError({
        en: "Too late — one of these players has played a rated set since, so changing this would mean recomputing every rating after it.",
        es: "Demasiado tarde: uno de estos jugadores ya jugó una partida clasificatoria, así que cambiar esto exigiría recalcular todas las puntuaciones posteriores.",
      });
    }
    // Same fields a report would have set, so the win/loss badge and the
    // rivals record read right — applyEloAndConfirm does not set these.
    await tx.ratingMatch.update({
      where: { id: matchId },
      data: { reportedWinnerId: winnerId, reportedById: winnerId, reportedAt: new Date() },
    });
    await applyEloAndConfirm(tx, match, winnerId, ConfirmationMethod.ADMIN_RESOLVED, null);
  });
}

/**
 * Credits a cancelled set that is no longer convertible, at today's ratings.
 *
 * adminConfirmCancelledMatch refuses once either player has confirmed a set
 * since, because inserting a result *at its original place* would mean
 * recomputing every rating after it. This does not try to: the set is rated
 * now, against both players' current numbers, exactly as if they had played
 * it today. Nothing earlier is rewritten, so no later match moves.
 *
 * What that costs is chronology — a set from two days ago lands on the
 * history with today's deltas — and that is the honest trade for the case
 * this exists to serve: the result is not in doubt, only late. The first one
 * was a set whose game 4 was played but never reported, where both players
 * then left and the match expired into a cancel; the winner had five rated
 * sets behind it by the time a mod looked. The alternative on offer was
 * hand-written SQL, which is how a set ends up rated right and still
 * displaying as a loss (see adminForceConfirmMatch).
 *
 * Deliberately a separate entry point rather than a flag on the one above:
 * the guard there is correct for the ordinary case and should keep refusing
 * by default, so taking the chronology hit has to be something a mod picks.
 */
export async function adminCreditLateCancelledMatch(matchId: string, winnerId: string) {
  await prisma.$transaction(async (tx) => {
    const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
    if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
    if (match.status !== MatchStatus.CANCELLED) {
      throw new LocalizedError({
        en: "This match was not cancelled",
        es: "Esta partida no fue cancelada",
      });
    }
    if (winnerId !== match.player1Id && winnerId !== match.player2Id) {
      throw new LocalizedError({
        en: "Winner must be one of the two players",
        es: "El ganador debe ser uno de los dos jugadores",
      });
    }
    // Use the ordinary path while it is still open: it keeps the set in its
    // own place on the ladder, which is strictly better than crediting it late.
    if (await cancelledMatchIsConvertible(tx, match)) {
      throw new LocalizedError({
        en: "This set is still convertible normally — use that instead, it keeps the original rating order.",
        es: "Este set todavía se puede convertir normalmente — usa esa opción, conserva el orden original.",
      });
    }
    await tx.ratingMatch.update({
      where: { id: matchId },
      data: { reportedWinnerId: winnerId, reportedById: winnerId, reportedAt: new Date() },
    });
    await applyEloAndConfirm(tx, match, winnerId, ConfirmationMethod.ADMIN_RESOLVED, null);
  });
}

/**
 * Cancelled sets from this season that can no longer be converted normally,
 * newest first — the ones adminCreditLateCancelledMatch is for. Listing them
 * is half the point on its own: a cancelled set is invisible everywhere else,
 * which is how an ordinary unreported game 4 turned into a public accusation
 * that a mod had deleted their own loss.
 */
export async function listLateCancelledMatches(take = 25) {
  const activeSeason = await prisma.season.findFirst({ where: { endsAt: null }, orderBy: { startsAt: "desc" } });
  if (!activeSeason) return [];
  const candidates = await prisma.ratingMatch.findMany({
    where: { status: MatchStatus.CANCELLED, createdAt: { gte: activeSeason.startsAt } },
    orderBy: { createdAt: "desc" },
    take: take * 4,
    include: {
      player1: { select: { id: true, username: true, rating: true } },
      player2: { select: { id: true, username: true, rating: true } },
      games: { select: { gameNumber: true, winnerId: true }, orderBy: { gameNumber: "asc" } },
    },
  });
  const out: typeof candidates = [];
  for (const m of candidates) {
    if (out.length >= take) break;
    // Only the ones the normal button cannot take — the other list has those.
    if (!(await cancelledMatchIsConvertible(prisma, m))) out.push(m);
  }
  return out;
}

/**
 * Cancelled sets involving a named player, newest first.
 *
 * The list above only reaches the most recent handful, and the set someone
 * asks about is usually further back — there were 2,528 cancels in the
 * season by 2026-11-04, 68 of them newer than the one that got questioned.
 * Searching by name is what a mod actually does when a player says "where
 * did my set go", and being unable to do it is what let an unreported game 4
 * look like a moderator deleting their own loss.
 */
export async function findCancelledMatchesForPlayer(query: string, take = 20) {
  const name = query.trim();
  if (name.length < 2) return [];
  const players = await prisma.user.findMany({
    where: { username: { contains: name, mode: "insensitive" } },
    select: { id: true },
    take: 25,
  });
  if (players.length === 0) return [];
  const ids = players.map((p) => p.id);
  return prisma.ratingMatch.findMany({
    where: {
      status: MatchStatus.CANCELLED,
      OR: [{ player1Id: { in: ids } }, { player2Id: { in: ids } }],
    },
    orderBy: { createdAt: "desc" },
    take,
    include: {
      player1: { select: { id: true, username: true, rating: true } },
      player2: { select: { id: true, username: true, rating: true } },
      games: { select: { gameNumber: true, winnerId: true }, orderBy: { gameNumber: "asc" } },
    },
  });
}

/**
 * Recent cancelled sets a mod could still convert, newest first.
 *
 * Deliberately only lists the convertible ones: a cancel that can no longer
 * be undone is not something to offer and then refuse, and the list would
 * otherwise fill with thousands of ordinary cancels nobody will ever touch.
 */
export async function listConvertibleCancelledMatches(take = 40) {
  const activeSeason = await prisma.season.findFirst({ where: { endsAt: null }, orderBy: { startsAt: "desc" } });
  if (!activeSeason) return [];
  const candidates = await prisma.ratingMatch.findMany({
    where: { status: MatchStatus.CANCELLED, createdAt: { gte: activeSeason.startsAt } },
    orderBy: { createdAt: "desc" },
    // A generous read before filtering: most recent cancels have a later set
    // behind them, so the convertible ones are a thin slice off the top.
    take: take * 25,
    include: {
      player1: { select: { id: true, username: true, rating: true } },
      player2: { select: { id: true, username: true, rating: true } },
    },
  });
  const out: typeof candidates = [];
  for (const m of candidates) {
    if (out.length >= take) break;
    if (await cancelledMatchIsConvertible(prisma, m)) out.push(m);
  }
  return out;
}
