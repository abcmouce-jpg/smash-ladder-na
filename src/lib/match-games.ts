import { prisma, TX_OPTIONS, withTransientRetry } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { ConfirmationMethod, MatchMode, MatchStatus, UserRole } from "@/generated/prisma/enums";
import { applyEloAndConfirm } from "@/lib/matches";
import { GAME_ONE_STAGES, COUNTERPICK_STAGES, STRIKING_STAGES } from "@/lib/stages";
import { RANDITTO_STAGE } from "@/lib/randitto";
import { SMASH_CHARACTERS, isMiiCharacter, MOVESET_PATTERN } from "@/lib/characters";
import { sendDiscordDM } from "@/lib/discord-bot";
import { applyTimeoutCooldown } from "@/lib/queue-cooldown";
import { isNotificationEnabled } from "@/lib/notifications";
import { LocalizedError } from "@/lib/localized-error";

export const GAMES_TO_WIN = 3; // best-of-5
const MAX_GAMES = 2 * GAMES_TO_WIN - 1;

// Indirection so `Date.now()` isn't called directly in a component's render
// body (Server Components render once per request — there's no memoization/
// re-render concern here — but the lint rule can't tell the difference).
export function secondsUntil(deadline: Date) {
  return Math.max(0, Math.ceil((deadline.getTime() - Date.now()) / 1000));
}

function requireParticipant(match: { player1Id: string; player2Id: string }, userId: string) {
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }
}

// How long a player has to finish their whole turn — every strike they owe
// at once, or the final-stage pick — before it auto-resolves for them. One
// continuous clock per turn: anchored when the turn begins and only reset
// when the turn passes to the other side, not after each individual ban.
// When it does expire, the player's full allotment of bans for that turn is
// applied automatically (see autoResolveStaleTurn). Stage selection happens
// live during a session, unlike the 24h match-level no-report timeout, so
// this needs to be short enough to actually unstick a stalled/AFK opponent
// mid-session.
export const STRIKE_TIMEOUT_MS = 60 * 1000;

// How long a match waits for a report before the cron finalizer steps in
// (see autoConfirmStaleGameReport / finalize.ts). Shortened from 24h after
// a batch of sets sat all night with a losing player just never reporting
// — a shorter window means the honest side isn't stuck till the next day.
export const MATCH_TTL_MS = 3 * 60 * 60 * 1000;

// How long the OTHER player has to confirm once one side has reported a
// finished game's result — measured from that report (see reportedAt), not
// from when the stage was picked, so actually playing the game (which can
// legitimately run 7+ minutes) never eats into this window. Distinct from
// the 3h match-level no-report fallback above (MATCH_TTL_MS), which is what
// applies if NEITHER side has reported anything at all. Once this elapses
// with only one report in, autoResolveStaleGameReport accepts it and
// charges the silent side a no-show.
//
// Lowered from 15 to 5 minutes on 2026-08-06 in response to a report of the
// honest player's queue staying blocked too long after an opponent bailed
// post-game without reporting. That change initially anchored the clock on
// turnStartedAt (stage-pick time) rather than reportedAt, which a community
// dev caught as a regression — 5 minutes from stage-pick could expire before
// a normal-length game even finished. Anchoring on reportedAt instead (this
// version) fixes that: this duration now purely covers "waiting on the
// other side to also report," so 5 minutes is safe again.
export const REPORT_TIMEOUT_MS = 5 * 60 * 1000;

// Picks `count` distinct stages from `pool`, uniformly at random.
function randomStages(pool: readonly string[], count: number): string[] {
  const remaining = [...pool];
  const picks: string[] = [];
  while (picks.length < count && remaining.length > 0) {
    const i = Math.floor(Math.random() * remaining.length);
    picks.push(remaining.splice(i, 1)[0]);
  }
  return picks;
}

// Lazy, not cron-driven (the finalize cron runs only daily — far too coarse
// for a live in-session timer): checked on every read, same idea as
// liftExpiredSuspension in account.ts. On games 2+ a stalled turn of ANY kind
// — a ban, or the final pick — defaults to the previous game's stage, so the
// set just runs it back rather than guessing a random stage for a player
// who's gone quiet. Game 1 (nothing to repeat) and a previous stage already
// banned this game fall back to a uniformly random resolution.
async function autoResolveStaleTurn(matchId: string) {
  const game = await prisma.matchGame.findFirst({
    where: { matchId, winnerId: null, finalStage: null },
    orderBy: { gameNumber: "desc" },
    include: { match: { select: { mode: true } } },
  });
  if (!game) return;
  // The strike/pick clock doesn't apply until both characters are locked in
  // — striking can't even start before then (see bothCharactersLocked), so
  // a turnStartedAt that predates both lock-ins (e.g. the game row's own
  // creation timestamp) should never trigger an auto-resolve here. Stalling
  // on character selection itself is handled separately, by
  // autoResolveStaleCharacterPick.
  if (!bothCharactersLocked(game, game.match.mode)) return;
  if (Date.now() - game.turnStartedAt.getTime() < STRIKE_TIMEOUT_MS) return;

  // The stage the previous game was played on, if it's still on the table —
  // what a stalled game-2+ FINAL PICK defaults to. Null on game 1 (nothing to
  // repeat) or once it's been banned this game, in which case a random pick
  // takes over. Same "run it back" stage as pickSameStage.
  //
  // Deliberately not used by the ban branch below. It used to be: a stale ban
  // turn on games 2+ set this stage outright, skipping the rest of striking
  // and the final pick. That handed the stalling player the result — on a
  // counterpick game the striker IS the previous game's winner, so going quiet
  // for the length of the clock guaranteed them a replay of the stage they had
  // just won on, and took the loser's counterpick away entirely. Worse, the
  // proposal shortcut ("Small?") names that stage, so suggesting it and then
  // sitting out the clock looked — correctly — like the site forcing a
  // suggestion through without the other side ever accepting it. A stalled ban
  // now just spends the bans; the pick still belongs to whoever owns it.
  const allGames = await prisma.matchGame.findMany({ where: { matchId } });
  const previousStage = lastPlayedStage(allGames, game.gameNumber);
  const repeatStage = previousStage && game.stagesRemaining.includes(previousStage) ? previousStage : null;

  const striker = actorForStrike(game);
  if (striker) {
    // A stale ban turn resolves wholesale: the player's ENTIRE allotment of
    // bans for this turn is applied at once, randomly from what's left, rather
    // than one strike per lazy check — the turn is one continuous window, so
    // it resolves at its single deadline. The next actor gets a fresh clock.
    const count = game.struckStages.length;
    const owed =
      striker === game.actorAId ? game.actorAStrikes - count : game.actorAStrikes + game.actorBStrikes - count;
    const strikes = randomStages(game.stagesRemaining, owed);
    if (strikes.length === 0) return;
    const struckStages = [...game.struckStages, ...strikes];
    await prisma.matchGame.updateMany({
      where: { id: game.id, struckStages: { equals: game.struckStages } },
      data: {
        stagesRemaining: game.stagesRemaining.filter((s) => !strikes.includes(s)),
        struckStages,
        ...(turnPassesToNextActor(game, struckStages, striker) ? { turnStartedAt: new Date() } : {}),
      },
    });
    return;
  }

  // The final pick: games 2+ default to the previous game's stage when it's
  // still on the table (see repeatStage above); otherwise a uniformly random
  // pick from what's left. Game 1 has no previous stage to repeat.
  const stage = repeatStage ?? game.stagesRemaining[Math.floor(Math.random() * game.stagesRemaining.length)];
  if (!stage) return;
  // turnStartedAt marks when the current phase began — resetting it here (and
  // in the pick actions) is what anchors the report clock for the game.
  await prisma.matchGame.updateMany({
    where: { id: game.id, finalStage: null },
    data: { finalStage: stage, proposedStage: null, proposedById: null, turnStartedAt: new Date() },
  });
}

// How long a player has to lock in a character before it costs them the
// game. Longer than STRIKE_TIMEOUT_MS on purpose: picking a stage is one
// click among a handful of options already narrowed down, while picking a
// character means scrolling a full roster and actually deciding — 60s (the
// original value) turned out to forfeit people who were still reading the
// list, with no on-screen warning that a clock was even running (see the
// "Xs left" text in CharacterPickSection). Deliberately not a random
// assignment either way: picking a character for someone is a much bigger
// deal than picking a stage for them.
//
// Game 1 is a blind simultaneous pick, so both players share ONE window of
// this length: it's opened when the game row is created and a lock-in never
// touches it, so the second player to decide is racing the same clock the
// first one was. Games 2+ pick sequentially (actorA first, then actorB with
// actorA's choice visible) and so do get a fresh window per picker — see
// pickGameCharacter.
export const CHARACTER_TIMEOUT_MS = 2 * 60 * 1000;

// A games-2+ character timeout doesn't end anything: it defaults the side that
// stalled to the character they played in the game before, so the set keeps
// moving instead of someone winning on a clock. A pick the other side already
// made is a deliberate choice — including a fresh counterpick — and is left
// exactly as it is.
//
// Seats flip between games (actorA is always the previous winner), so the
// default is looked up by player id rather than by seat. Leaves the game alone
// if the previous row has nothing to fall back to, which then falls through to
// the match-level no-report expiry like any other stuck game.
async function replayPreviousGame(
  matchId: string,
  game: {
    id: string;
    gameNumber: number;
    actorAId: string;
    actorBId: string;
    actorACharacter: string | null;
    actorBCharacter: string | null;
  },
) {
  // Reached with exactly one side locked in (see the caller). On these games
  // that is always actorA, since actorB cannot pick until actorA has — but this
  // is written for whichever slot is actually open rather than assuming it.
  const fill = game.actorACharacter === null ? game.actorAId : game.actorBId;
  const otherCharacter = fill === game.actorAId ? game.actorBCharacter : game.actorACharacter;
  if (otherCharacter === null) return; // both open — nothing stalled to resolve

  const previous = await prisma.matchGame.findUnique({
    where: { matchId_gameNumber: { matchId, gameNumber: game.gameNumber - 1 } },
  });
  if (!previous) return;

  const character = previous.actorAId === fill ? previous.actorACharacter : previous.actorBCharacter;
  const moveset = previous.actorAId === fill ? previous.actorAMoveset : previous.actorBMoveset;
  if (!character) return; // they never played a game to fall back to

  await prisma.matchGame.updateMany({
    // Compare-and-set on what was just read, so a pick landing between that read
    // and this write wins rather than being overwritten by the default.
    where: {
      id: game.id,
      finalStage: null,
      actorACharacter: game.actorACharacter,
      actorBCharacter: game.actorBCharacter,
    },
    data: {
      ...(fill === game.actorAId
        ? { actorACharacter: character, actorAMoveset: moveset }
        : { actorBCharacter: character, actorBMoveset: moveset }),
      // The stage phase is skipped outright: a stalled pick falls back to the
      // stage the last game was played on, not a fresh round of striking. If the
      // previous game somehow has no stage recorded, this is left null and the
      // normal strike/pick phase runs instead.
      ...(previous.finalStage ? { finalStage: previous.finalStage, proposedStage: null, proposedById: null } : {}),
      // Anchors the report clock from now, same as picking a stage does.
      turnStartedAt: new Date(),
    },
  });
}

// Lazy, same pattern as autoResolveStaleTurn, and the only thing that resolves a
// stalled character pick. What a timeout DOES depends on the game:
//
//   Game 1 — forfeits the WHOLE SET to whichever side actually locked in, once
//   the other side has had their CHARACTER_TIMEOUT_MS window (the shared game-1
//   clock, never reset by a lock-in — see pickGameCharacter) and still hasn't.
//   Mirrors autoConfirmStaleGameReport's "accept whoever showed up, penalize the
//   ghost" philosophy, and ends the whole match rather than just this game (see
//   applyEloAndConfirm below): a player who's stopped locking in characters is
//   not coming back for the next one either. If NEITHER side has locked in, this
//   deliberately does nothing — that's rare enough (both players AFK at once) to
//   just fall through to the existing whole-match no-report expiry instead of
//   inventing a second fallback.
//
//   Games 2+ — resolves the GAME rather than the set: both characters and the
//   stage come from the game just played, so the set continues with the same
//   matchup instead of someone losing to a clock. Nothing is forfeited and no
//   cooldown is charged for it; a player who stays quiet through the game itself
//   is still handled by the report clock below.
async function autoResolveStaleCharacterPick(match: {
  id: string;
  player1Id: string;
  player2Id: string;
  mode: MatchMode;
}) {
  const game = await prisma.matchGame.findFirst({
    where: { matchId: match.id, winnerId: null, finalStage: null },
    orderBy: { gameNumber: "desc" },
  });
  if (!game) return;
  if (bothCharactersLocked(game, match.mode)) return;
  if (Date.now() < game.characterPickDeadline.getTime()) return;

  const aLocked = game.actorACharacter !== null;
  const bLocked = game.actorBCharacter !== null;
  if (aLocked === bLocked) return; // neither locked in — leave it to the match-level timeout

  if (game.gameNumber > 1) {
    await replayPreviousGame(match.id, game);
    return;
  }

  const winnerId = aLocked ? game.actorAId : game.actorBId;
  const ghostId = aLocked ? game.actorBId : game.actorAId;

  const claimed = await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      // Claim the MATCH itself, not just the game — this now decides the
      // whole set, so the match-level reportedWinnerId is what guards
      // against a racing caller (another lazy check, or the cron
      // finalizer's equivalent path) double-processing the same match.
      const claim = await tx.ratingMatch.updateMany({
        where: { id: match.id, reportedWinnerId: null },
        data: { reportedWinnerId: winnerId, reportedById: winnerId, reportedAt: new Date() },
      });
      if (claim.count === 0) return false; // already resolved by a racing request
      // Mark the stale game itself decided too, so match history shows a
      // clean record instead of a trailing game stuck with no result.
      await tx.matchGame.updateMany({ where: { id: game.id, winnerId: null }, data: { winnerId } });
      await applyEloAndConfirm(tx, match, winnerId, ConfirmationMethod.AUTO_TIMEOUT, null);
      await applyTimeoutCooldown(tx, ghostId);
      return true;
    }, TX_OPTIONS),
  );
  if (!claimed) return;

  // Mods get pinged on every one of these, not just when a player happens to
  // complain — this is exactly the kind of silent, easy-to-miss forfeit that
  // slipped by unnoticed before (see adminSetGameWinner/adminResetMatchToZero
  // in disputes.ts for the tools to review or undo it from here).
  const [winner, ghost, mods] = await Promise.all([
    prisma.user.findUnique({ where: { id: winnerId }, select: { username: true } }),
    prisma.user.findUnique({
      where: { id: ghostId },
      select: { username: true, discordId: true, notificationsDisabled: true },
    }),
    prisma.user.findMany({ where: { role: { in: [UserRole.MOD, UserRole.ADMIN] } }, select: { discordId: true } }),
  ]);
  if (!winner || !ghost) return;
  await Promise.all([
    isNotificationEnabled(ghost, "DM_MATCH_FORFEIT") &&
      sendDiscordDM(
        ghost.discordId,
        `⏱️ Your set vs ${winner.username} was forfeited to them — you didn't lock in a character in time on game ${game.gameNumber}. If that's wrong (site issue, disconnect, etc.), flag it to a mod.`,
      ),
    ...mods.map((mod) =>
      sendDiscordDM(
        mod.discordId,
        `⏱️ Character-pick forfeit: ${winner.username} awarded the whole set over ${ghost.username} on game ${game.gameNumber} (match ${match.id}). Review at /admin/live if this looks unfair.`,
      ),
    ),
  ]);
}

// Lazy, same pattern as autoResolveStaleTurn / autoResolveStaleCharacterPick
// — the finalize cron only runs daily, far too coarse for an in-session
// deadline. Anchored on reportedAt (when the FIRST report came in), not
// turnStartedAt (when the stage was picked) — the latter was the original
// bug report — a game can legitimately take 7+ minutes to actually play
// out, and anchoring the report clock on stage-pick meant that play time was
// silently eating into the reporting window, or (after REPORT_TIMEOUT_MS was
// shortened) could expire before a normal-length game even finished. Once
// exactly one side reports, the other has REPORT_TIMEOUT_MS to confirm before
// the lone report is accepted — mirrors autoConfirmStaleGameReport's "accept
// whoever showed up, penalize the ghost" philosophy, but ends the WHOLE
// match rather than just this game (see applyEloAndConfirm below), same
// reasoning as autoResolveStaleCharacterPick: someone who's stopped
// confirming reports isn't coming back to play out the rest of the set. If
// nobody has reported yet, deliberately do nothing: there's no fair way to
// pick a winner from two silent sides, so that falls through to the
// match-level TTL (closeOutUnansweredLead / plain expiry) instead — and
// critically, this means a game still being played (nobody's reported
// because it isn't over) is never at risk of this timing out.
// Disputed games (secondReportById set) are a mod's call and are never
// touched here.
async function autoResolveStaleGameReport(match: {
  id: string;
  player1Id: string;
  player2Id: string;
  status: MatchStatus;
}) {
  if (match.status !== MatchStatus.PENDING_REPORT && match.status !== MatchStatus.REPORTED) {
    return; // mod-ruled or finished matches shouldn't shift under anyone
  }

  const game = await prisma.matchGame.findFirst({
    where: { matchId: match.id, winnerId: null, finalStage: { not: null } },
    orderBy: { gameNumber: "desc" },
  });
  if (!game) return;
  if (game.secondReportById) return; // disputed — a mod resolves it
  if (!game.reportedById || !game.reportedWinnerId || !game.reportedAt) return; // nobody reported yet
  if (Date.now() - game.reportedAt.getTime() < REPORT_TIMEOUT_MS) return;

  const reportedWinnerId = game.reportedWinnerId;
  const nonReporterId = game.reportedById === match.player1Id ? match.player2Id : match.player1Id;

  const confirmed = await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      // Claim the MATCH itself, not just the game — see
      // autoResolveStaleCharacterPick's identical comment above.
      const claim = await tx.ratingMatch.updateMany({
        where: { id: match.id, reportedWinnerId: null },
        data: { reportedWinnerId, reportedById: reportedWinnerId, reportedAt: new Date() },
      });
      if (claim.count === 0) return false; // already decided by a racing request
      await tx.matchGame.updateMany({
        where: { id: game.id, winnerId: null, reportedById: { not: null } },
        data: { winnerId: reportedWinnerId },
      });
      await applyEloAndConfirm(tx, match, reportedWinnerId, ConfirmationMethod.AUTO_TIMEOUT, null);
      await applyTimeoutCooldown(tx, nonReporterId);
      return true;
    }, TX_OPTIONS),
  );
  if (!confirmed) return;

  // Ghost gets a DM, mods get pinged — same as the character-pick forfeit;
  // this is exactly the kind of silent, easy-to-miss resolution that slips by
  // unnoticed otherwise (see adminSetGameWinner/adminResetMatchToZero in
  // disputes.ts for the tools to review or undo it).
  const [winner, ghost, mods] = await Promise.all([
    prisma.user.findUnique({ where: { id: reportedWinnerId }, select: { username: true } }),
    prisma.user.findUnique({
      where: { id: nonReporterId },
      select: { username: true, discordId: true, notificationsDisabled: true },
    }),
    prisma.user.findMany({ where: { role: { in: [UserRole.MOD, UserRole.ADMIN] } }, select: { discordId: true } }),
  ]);
  if (!winner || !ghost) return;
  await Promise.all([
    isNotificationEnabled(ghost, "DM_MATCH_FORFEIT") &&
      sendDiscordDM(
        ghost.discordId,
        `⏱️ Your set vs ${winner.username} was forfeited to them — their game ${game.gameNumber} report was auto-confirmed since you didn't respond in time. If that's wrong (site issue, disconnect, etc.), flag it to a mod.`,
      ),
    ...mods.map((mod) =>
      sendDiscordDM(
        mod.discordId,
        `⏱️ Auto-confirmed report forfeit: ${winner.username} awarded the whole set over ${ghost.username} on game ${game.gameNumber} (match ${match.id}) after they didn't confirm in time. Review at /admin/live if this looks unfair.`,
      ),
    ),
  ]);
}

export async function getMatchGames(matchId: string) {
  await autoResolveStaleTurn(matchId);
  const match = await prisma.ratingMatch.findUnique({
    where: { id: matchId },
    select: { id: true, player1Id: true, player2Id: true, status: true, mode: true },
  });
  if (match) {
    await autoResolveStaleCharacterPick(match);
    await autoResolveStaleGameReport(match);
  }
  return prisma.matchGame.findMany({ where: { matchId }, orderBy: { gameNumber: "asc" } });
}

export async function getCurrentGame(matchId: string) {
  return prisma.matchGame.findFirst({ where: { matchId, winnerId: null }, orderBy: { gameNumber: "asc" } });
}

export async function startFirstGame(userId: string, matchId: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  requireParticipant(match, userId);

  const existing = await prisma.matchGame.findUnique({
    where: { matchId_gameNumber: { matchId, gameNumber: 1 } },
  });
  if (existing) return; // already started by the other player — benign

  const actorAId = Math.random() < 0.5 ? match.player1Id : match.player2Id;
  const actorBId = actorAId === match.player1Id ? match.player2Id : match.player1Id;

  await prisma.matchGame.create({
    data: {
      matchId,
      gameNumber: 1,
      actorAId,
      actorAStrikes: STRIKING_STAGES ? 1 : 0,
      actorBId,
      actorBStrikes: STRIKING_STAGES ? 2 : 0,
      stagesRemaining: [...GAME_ONE_STAGES],
      characterPickDeadline: new Date(Date.now() + CHARACTER_TIMEOUT_MS),
      // Randitto hands out the fighters, so the pick phase has nothing to ask.
      // Writing them at creation means every downstream check that waits on
      // "both characters locked in" is already satisfied, rather than each of
      // them needing to learn about the mode.
      ...randittoSeats(match.mode),
    },
  });
}

// Re-opens game 1's blind-pick window when the pair is visibly still setting
// the match up.
//
// The game-1 clock is opened by whichever side presses "Start Game 1", which in
// practice lands seconds after pairing — before the host has even created the
// arena. Every minute then spent waiting for the room code came straight out of
// the one shared pick window, because a game-1 lock-in never restarts it (see
// CHARACTER_TIMEOUT_MS and pickGameCharacter). A player sitting right there
// watching chat for the ID could therefore be forfeited the WHOLE SET moments
// after it finally arrived: in the report that prompted this, the host posted
// the ID 14 seconds before the deadline and the set was handed to them 16
// seconds later, costing the other side ~32 rating and a 15-minute queue
// cooldown for a match they were present for the entire time.
//
// So any sign that the two of them are still getting into the arena — the host
// entering the room code, or either player saying anything in match chat —
// starts a full window over from that moment. Setup time is no longer charged
// to the picker.
//
// Three deliberate limits:
//   * Extension only, never a shortening — a deadline already further out than
//     a fresh window is left alone, so this can only ever give a player MORE
//     time, and no call can bring a forfeit forward.
//   * Game 1 only. Later games are picked inside an arena that already exists,
//     and their timeout costs a character rather than the set.
//   * It does not disable the timeout. A pair that goes quiet for good still
//     hits this window, and MATCH_TTL_MS backstops the match either way. The
//     only thing a chatty pair can do is keep postponing the forfeit, which is
//     exactly the case where nobody is actually AFK.
//
// Randitto games are skipped for free: randittoSeats writes finalStage at
// creation, so they never match the filter below (nor does a game that has
// reached the strike phase, which runs on STRIKE_TIMEOUT_MS instead).
export async function extendGameOnePickWindowForSetup(matchId: string) {
  const deadline = new Date(Date.now() + CHARACTER_TIMEOUT_MS);
  await prisma.matchGame.updateMany({
    where: {
      matchId,
      gameNumber: 1,
      winnerId: null,
      finalStage: null,
      characterPickDeadline: { lt: deadline },
      OR: [{ actorACharacter: null }, { actorBCharacter: null }],
    },
    data: { characterPickDeadline: deadline },
  });
}

// Who strikes next, or null once the strike phase is done and it's time to pick.
function actorForStrike(game: {
  actorAId: string;
  actorBId: string;
  actorAStrikes: number;
  actorBStrikes: number;
  struckStages: string[];
}) {
  const count = game.struckStages.length;
  if (count < game.actorAStrikes) return game.actorAId;
  if (count < game.actorAStrikes + game.actorBStrikes) return game.actorBId;
  return null;
}

// Whoever struck fewer stages picks the final one from what's left.
function picker(game: { actorAId: string; actorBId: string; actorAStrikes: number; actorBStrikes: number }) {
  return game.actorAStrikes < game.actorBStrikes ? game.actorAId : game.actorBId;
}

// The stage-strike clock spans a player's whole turn — all the strikes they
// owe at once — rather than resetting after each individual ban. The only
// time a strike hands out a fresh window is when it ends the striker's turn
// and passes the baton (to the other striker, or to the final pick).
function turnPassesToNextActor(
  game: { actorAId: string; actorBId: string; actorAStrikes: number; actorBStrikes: number },
  struckStages: string[],
  currentActor: string,
) {
  return actorForStrike({ ...game, struckStages }) !== currentActor;
}

// Stage selection doesn't start until both sides have locked in a character
// — not just your own. Without this, striking could start blind (fine for
// game 1) while the other side still hasn't picked at all, letting the
// strike-timeout clock tick down against someone who hasn't even reached
// the character screen yet.
//
// Randitto has no character phase at all: Smash hands out the fighters, so
// there is nothing for a player to lock in and nothing for the site to know.
// Answering "yes, done" is what keeps the phase that does not apply from
// being presented — it was still showing a picker, and players were filling
// it in by hand (one of them picked the literal "Random" entry), which is
// precisely the chore the mode exists to remove. The mode is required rather
// than defaulted: a silently-defaulted mode is the shape of the pairing bug
// this same queue already produced.
export function bothCharactersLocked(
  game: { actorACharacter: string | null; actorBCharacter: string | null },
  mode: MatchMode,
) {
  if (mode === MatchMode.RANDITTO) return true;
  return game.actorACharacter !== null && game.actorBCharacter !== null;
}

// For the UI: whose turn it is right now and whether they're striking or picking.
export function gameTurnState(game: {
  actorAId: string;
  actorBId: string;
  actorAStrikes: number;
  actorBStrikes: number;
  struckStages: string[];
  finalStage: string | null;
}): { phase: "striking" | "picking" | "done"; actorId: string | null } {
  if (game.finalStage) return { phase: "done", actorId: null };
  const striker = actorForStrike(game);
  if (striker) return { phase: "striking", actorId: striker };
  return { phase: "picking", actorId: picker(game) };
}

export type CharacterPickGame = {
  gameNumber: number;
  actorAId: string;
  actorBId: string;
  actorACharacter: string | null;
  actorAMoveset: string | null;
  actorBCharacter: string | null;
  actorBMoveset: string | null;
};

// Game 1 is a blind pick — neither side sees the other's character until
// both have locked one in. Games 2+ mirror the stage-strike order: actorA
// (the previous game's winner) must lock in first, then actorB picks with
// actorA's choice visible, so the loser gets to react.
//
// A Mii's moveset always reveals in lockstep with the character it's
// attached to — same gating, just carried alongside — so it's never
// visible to an opponent before the character itself would be.
export function characterPickState(
  game: CharacterPickGame,
  userId: string,
): {
  yourCharacter: string | null;
  yourMoveset: string | null;
  opponentCharacter: string | null;
  opponentMoveset: string | null;
  canPickNow: boolean;
} {
  const isActorA = userId === game.actorAId;
  const yourCharacter = isActorA ? game.actorACharacter : game.actorBCharacter;
  const yourMoveset = isActorA ? game.actorAMoveset : game.actorBMoveset;
  const theirCharacter = isActorA ? game.actorBCharacter : game.actorACharacter;
  const theirMoveset = isActorA ? game.actorBMoveset : game.actorAMoveset;

  if (game.gameNumber === 1) {
    const bothPicked = game.actorACharacter !== null && game.actorBCharacter !== null;
    return {
      yourCharacter,
      yourMoveset,
      opponentCharacter: bothPicked ? theirCharacter : null,
      opponentMoveset: bothPicked ? theirMoveset : null,
      canPickNow: yourCharacter === null,
    };
  }

  const actorALockedIn = game.actorACharacter !== null;
  return {
    yourCharacter,
    yourMoveset,
    opponentCharacter: theirCharacter,
    opponentMoveset: theirMoveset,
    canPickNow: yourCharacter === null && (isActorA || actorALockedIn),
  };
}

// Most players stick with the same character for the whole set — pre-fills
// the picker with whatever this player last locked in, most-recent game
// first, so game 1 (no prior game) and a fresh counterpick both just fall
// through to no default.
export function lastUsedCharacter(games: CharacterPickGame[], userId: string): string | null {
  const sorted = [...games].sort((a, b) => b.gameNumber - a.gameNumber);
  for (const game of sorted) {
    const character =
      game.actorAId === userId ? game.actorACharacter : game.actorBId === userId ? game.actorBCharacter : null;
    if (character) return character;
  }
  return null;
}

// Mirrors lastUsedCharacter, but for the moveset attached to a Mii pick —
// most recent game first, falling through to null if the player's most
// recent locked-in pick in this match wasn't a Mii (or they have none).
export function lastUsedMoveset(
  games: {
    gameNumber: number;
    actorAId: string;
    actorBId: string;
    actorACharacter: string | null;
    actorAMoveset: string | null;
    actorBCharacter: string | null;
    actorBMoveset: string | null;
  }[],
  userId: string,
): string | null {
  const sorted = [...games].sort((a, b) => b.gameNumber - a.gameNumber);
  for (const game of sorted) {
    if (game.actorAId === userId && game.actorACharacter) return game.actorAMoveset;
    if (game.actorBId === userId && game.actorBCharacter) return game.actorBMoveset;
  }
  return null;
}

// The most recent moveset this player used for each specific Mii in the match.
// Keyed by character so re-picking the same Mii in a later game can default to
// the code they used for *that* Mii, even if they played a different Mii (or a
// non-Mii) in between. Most recent game wins; non-Mii picks contribute nothing.
export function lastMovesetsByCharacter(games: CharacterPickGame[], userId: string): Record<string, string> {
  const sorted = [...games].sort((a, b) => b.gameNumber - a.gameNumber);
  const movesets: Record<string, string> = {};
  for (const game of sorted) {
    if (game.actorAId === userId && game.actorACharacter && game.actorAMoveset) {
      if (!(game.actorACharacter in movesets)) movesets[game.actorACharacter] = game.actorAMoveset;
    }
    if (game.actorBId === userId && game.actorBCharacter && game.actorBMoveset) {
      if (!(game.actorBCharacter in movesets)) movesets[game.actorBCharacter] = game.actorBMoveset;
    }
  }
  return movesets;
}

// Mirrors lastUsedCharacter, but for a player's 3-stage actorA strike turn
// (games 2+, where the previous game's winner strikes 3 from the shared
// COUNTERPICK_STAGES list) — powers the "Same Bans" shortcut. The
// struckStages.length >= 3 check naturally excludes an in-progress current
// turn, so callers don't need to filter that game out themselves.
export function lastSameBans(
  games: { gameNumber: number; actorAId: string; actorAStrikes: number; struckStages: string[] }[],
  userId: string,
): { gameNumber: number; stages: string[] } | null {
  const sorted = [...games].sort((a, b) => b.gameNumber - a.gameNumber);
  for (const game of sorted) {
    if (game.actorAId === userId && game.actorAStrikes === 3 && game.struckStages.length >= 3) {
      return { gameNumber: game.gameNumber, stages: game.struckStages.slice(0, 3) };
    }
  }
  return null;
}

// Mirrors lastSameBans, but for the "Run it back" pick shortcut — the
// immediately preceding game's finalStage, when there is one. Games are
// always numbered sequentially with no gaps, so "the previous game" is
// unambiguous; this doesn't need to scan further back like lastSameBans
// does (a striker's ban history can skip games since Same Bans is opt-in,
// but a decided game's finalStage never gets cleared).
export function lastPlayedStage(
  games: { gameNumber: number; finalStage: string | null }[],
  currentGameNumber: number,
): string | null {
  return games.find((g) => g.gameNumber === currentGameNumber - 1)?.finalStage ?? null;
}

export async function pickGameCharacter(
  userId: string,
  matchId: string,
  gameNumber: number,
  character: string,
  moveset?: string | null,
) {
  const game = await requireGame(matchId, gameNumber);
  if (userId !== game.actorAId && userId !== game.actorBId) {
    throw new LocalizedError({
      en: "Not a participant in this game",
      es: "No participas en este juego",
    });
  }
  if (!(SMASH_CHARACTERS as readonly string[]).includes(character)) {
    throw new LocalizedError({
      en: "Not a recognized character",
      es: "Personaje no reconocido",
    });
  }
  const isMii = isMiiCharacter(character);
  if (isMii && !MOVESET_PATTERN.test(moveset ?? "")) {
    throw new LocalizedError({
      en: "Moveset must be 4 digits, each 1-3",
      es: "El moveset debe tener 4 dígitos, cada uno de 1 a 3",
    });
  }
  const storedMoveset = isMii ? moveset! : null;

  const { canPickNow, yourCharacter } = characterPickState(game, userId);
  if (yourCharacter !== null)
    throw new LocalizedError({
      en: "You already picked your character for this game",
      es: "Ya elegiste tu personaje para este juego",
    });
  if (!canPickNow)
    throw new LocalizedError({
      en: "Wait for your opponent to pick their character first",
      es: "Espera a que tu rival elija su personaje primero",
    });

  const isActorA = userId === game.actorAId;
  const opponentAlreadyLocked = (isActorA ? game.actorBCharacter : game.actorACharacter) !== null;

  await prisma.matchGame.updateMany({
    where: {
      id: game.id,
      ...(isActorA ? { actorACharacter: null } : { actorBCharacter: null }),
    },
    data: {
      ...(isActorA
        ? { actorACharacter: character, actorAMoveset: storedMoveset }
        : { actorBCharacter: character, actorBMoveset: storedMoveset }),
      // Game 1 runs on a single shared window (see CHARACTER_TIMEOUT_MS), so
      // this lock-in deliberately leaves the deadline alone — restarting it
      // here would hand whoever picked second a fresh clock the first picker
      // never got, on what's supposed to be a blind simultaneous pick.
      // Games 2+ are sequential instead: the first lock-in does restart the
      // clock, giving the second picker their own full window rather than
      // whatever was left of the first picker's. Once both are locked the
      // pick clock is moot either way — the stage-strike clock below takes
      // over.
      ...(game.gameNumber === 1 ? {} : { characterPickDeadline: new Date(Date.now() + CHARACTER_TIMEOUT_MS) }),
      // This pick is the second lock-in — start the stage-strike clock now
      // rather than from whenever the game row was created, which could've
      // been arbitrarily long ago if character selection itself took a while.
      ...(opponentAlreadyLocked ? { turnStartedAt: new Date() } : {}),
    },
  });
}

async function requireGame(matchId: string, gameNumber: number) {
  const game = await prisma.matchGame.findUnique({
    where: { matchId_gameNumber: { matchId, gameNumber } },
    // The set's mode decides whether a character phase exists at all, and
    // every guard below that asks about one needs it (see bothCharactersLocked).
    include: { match: { select: { mode: true } } },
  });
  if (!game) throw new LocalizedError({ en: "Game not found", es: "Juego no encontrado" });
  return game;
}

export async function strikeGameStage(userId: string, matchId: string, gameNumber: number, stage: string) {
  const game = await requireGame(matchId, gameNumber);
  if (game.finalStage)
    throw new LocalizedError({
      en: "Stage already decided",
      es: "El escenario ya está decidido",
    });
  const actor = actorForStrike(game);
  if (!actor)
    throw new LocalizedError({
      en: "Striking is done — waiting on a pick",
      es: "El veto terminó — falta la selección",
    });
  if (actor !== userId)
    throw new LocalizedError({
      en: "Not your turn to strike",
      es: "No es tu turno de vetar",
    });
  if (!bothCharactersLocked(game, game.match.mode))
    throw new LocalizedError({
      en: "Both players must lock in their character before striking a stage",
      es: "Ambos deben confirmar su personaje antes de vetar un escenario",
    });
  if (!game.stagesRemaining.includes(stage))
    throw new LocalizedError({
      en: "Stage already struck or invalid",
      es: "Escenario ya vetado o inválido",
    });

  // Conditional on struckStages still matching what we read, so a racing
  // duplicate click can't apply against stale state. The turn clock only
  // resets when this strike ends the turn and passes it to the other side
  // — a player who still owes strikes keeps the same continuous window.
  await prisma.matchGame.updateMany({
    where: { id: game.id, struckStages: { equals: game.struckStages } },
    data: {
      stagesRemaining: game.stagesRemaining.filter((s) => s !== stage),
      struckStages: [...game.struckStages, stage],
      ...(turnPassesToNextActor(game, [...game.struckStages, stage], actor) ? { turnStartedAt: new Date() } : {}),
    },
  });
}

// Undo your own most recent strike, as long as nobody's struck after it —
// i.e. it's still (part of) your turn. Once the other side has struck since,
// yours is locked in; you can't reach back and change it.
export async function unstrikeLastGameStage(userId: string, matchId: string, gameNumber: number) {
  const game = await requireGame(matchId, gameNumber);
  if (game.finalStage)
    throw new LocalizedError({
      en: "Stage already decided",
      es: "El escenario ya está decidido",
    });
  if (game.struckStages.length === 0)
    throw new LocalizedError({
      en: "Nothing to undo yet",
      es: "Nada que deshacer todavía",
    });

  const lastIndex = game.struckStages.length - 1;
  const actorOfLastStrike = lastIndex < game.actorAStrikes ? game.actorAId : game.actorBId;
  if (actorOfLastStrike !== userId)
    throw new LocalizedError({
      en: "You can only undo your own most recent strike",
      es: "Solo puedes deshacer tu veto más reciente",
    });

  const lastStage = game.struckStages[lastIndex];
  // The turn goes back to the same player, so the whole-turn clock keeps
  // running — resetting it here would let strike+undo cycles farm fresh
  // windows out of a single turn.
  await prisma.matchGame.updateMany({
    where: { id: game.id, struckStages: { equals: game.struckStages } },
    data: {
      struckStages: game.struckStages.slice(0, -1),
      stagesRemaining: [...game.stagesRemaining, lastStage],
    },
  });
}

// One-click repeat of the same 3 stages this player struck the last time
// they were in this seat (see lastSameBans) — only usable at the very start
// of the turn, before any manual strikes, so it's all-or-nothing rather
// than a partial-fill.
export async function strikeSameBans(userId: string, matchId: string, gameNumber: number) {
  const game = await requireGame(matchId, gameNumber);
  if (game.finalStage)
    throw new LocalizedError({
      en: "Stage already decided",
      es: "El escenario ya está decidido",
    });
  const actor = actorForStrike(game);
  if (!actor)
    throw new LocalizedError({
      en: "Striking is done — waiting on a pick",
      es: "El veto terminó — falta la selección",
    });
  if (actor !== userId)
    throw new LocalizedError({
      en: "Not your turn to strike",
      es: "No es tu turno de vetar",
    });
  if (!bothCharactersLocked(game, game.match.mode))
    throw new LocalizedError({
      en: "Both players must lock in their character before striking a stage",
      es: "Ambos deben confirmar su personaje antes de vetar un escenario",
    });
  if (game.actorAId !== userId || game.actorAStrikes !== 3) {
    throw new LocalizedError({
      en: "Same Bans only applies to a 3-stage strike turn",
      es: "Mismos vetos solo aplica a un turno de 3 escenarios",
    });
  }
  if (game.struckStages.length !== 0)
    throw new LocalizedError({
      en: "Already struck this turn",
      es: "Ya vetaste en este turno",
    });

  const allGames = await prisma.matchGame.findMany({ where: { matchId } });
  const sameBans = lastSameBans(allGames, userId);
  if (!sameBans)
    throw new LocalizedError({
      en: "No prior bans to repeat",
      es: "No hay vetos previos que repetir",
    });
  if (!sameBans.stages.every((s) => game.stagesRemaining.includes(s))) {
    throw new LocalizedError({
      en: "Prior bans are no longer available",
      es: "Los vetos previos ya no están disponibles",
    });
  }

  await prisma.matchGame.updateMany({
    where: { id: game.id, struckStages: { equals: game.struckStages } },
    data: {
      stagesRemaining: game.stagesRemaining.filter((s) => !sameBans.stages.includes(s)),
      struckStages: [...game.struckStages, ...sameBans.stages],
      ...(turnPassesToNextActor(game, [...game.struckStages, ...sameBans.stages], actor)
        ? { turnStartedAt: new Date() }
        : {}),
    },
  });
}

export async function pickGameStage(userId: string, matchId: string, gameNumber: number, stage: string) {
  const game = await requireGame(matchId, gameNumber);
  if (game.finalStage)
    throw new LocalizedError({
      en: "Stage already decided",
      es: "El escenario ya está decidido",
    });
  if (actorForStrike(game) !== null)
    throw new LocalizedError({
      en: "Striking isn't finished yet",
      es: "El veto aún no termina",
    });
  if (picker(game) !== userId)
    throw new LocalizedError({
      en: "Not your turn to pick",
      es: "No es tu turno de elegir",
    });
  if (!bothCharactersLocked(game, game.match.mode))
    throw new LocalizedError({
      en: "Both players must lock in their character before picking a stage",
      es: "Ambos deben confirmar su personaje antes de elegir un escenario",
    });
  if (!game.stagesRemaining.includes(stage))
    throw new LocalizedError({
      en: "Not a valid remaining stage",
      es: "No es un escenario válido de los que quedan",
    });

  // turnStartedAt is the report clock's anchor: whoever picks the final stage
  // starts the REPORT_TIMEOUT_MS window to report this game's result.
  await prisma.matchGame.updateMany({
    where: { id: game.id, finalStage: null },
    data: { finalStage: stage, proposedStage: null, proposedById: null, turnStartedAt: new Date() },
  });
}

// "Run it back" — one-click repeat of the previous game's stage, for the
// player whose turn it is to pick. Only works if that stage happens to
// still be in stagesRemaining (the other side's bans this game may have
// taken it off the table).
export async function pickSameStage(userId: string, matchId: string, gameNumber: number) {
  const game = await requireGame(matchId, gameNumber);
  if (game.finalStage)
    throw new LocalizedError({
      en: "Stage already decided",
      es: "El escenario ya está decidido",
    });
  if (actorForStrike(game) !== null)
    throw new LocalizedError({
      en: "Striking isn't finished yet",
      es: "El veto aún no termina",
    });
  if (picker(game) !== userId)
    throw new LocalizedError({
      en: "Not your turn to pick",
      es: "No es tu turno de elegir",
    });
  if (!bothCharactersLocked(game, game.match.mode))
    throw new LocalizedError({
      en: "Both players must lock in their character before picking a stage",
      es: "Ambos deben confirmar su personaje antes de elegir un escenario",
    });

  const allGames = await prisma.matchGame.findMany({ where: { matchId } });
  const stage = lastPlayedStage(allGames, gameNumber);
  if (!stage)
    throw new LocalizedError({
      en: "No previous game to repeat",
      es: "No hay juego previo que repetir",
    });
  if (!game.stagesRemaining.includes(stage))
    throw new LocalizedError({
      en: "That stage isn't available this game",
      es: "Ese escenario no está disponible este juego",
    });

  await prisma.matchGame.updateMany({
    where: { id: game.id, finalStage: null },
    data: { finalStage: stage, proposedStage: null, proposedById: null, turnStartedAt: new Date() },
  });
}

// Mutual-agreement shortcut: either player proposes a stage from what's
// still on the table, the other side accepts or declines. Deliberately not
// gated on bothCharactersLocked or whose turn it is to strike/pick — unlike
// a ban or a pick, agreeing on a stage doesn't depend on either, so this
// works through character select and regardless of turn order (including
// game 1's blind pick, where Run it back/Same Bans don't apply).
export async function proposeGameStage(userId: string, matchId: string, gameNumber: number, stage: string) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  requireParticipant(match, userId);

  const game = await requireGame(matchId, gameNumber);
  if (game.finalStage)
    throw new LocalizedError({
      en: "Stage already decided",
      es: "El escenario ya está decidido",
    });
  if (!game.stagesRemaining.includes(stage))
    throw new LocalizedError({
      en: "Stage already struck or invalid",
      es: "Escenario ya vetado o inválido",
    });

  await prisma.matchGame.updateMany({
    where: { id: game.id, finalStage: null },
    data: { proposedStage: stage, proposedById: userId },
  });
}

export async function withdrawProposedStage(userId: string, matchId: string, gameNumber: number) {
  const game = await requireGame(matchId, gameNumber);
  if (game.proposedById !== userId)
    throw new LocalizedError({
      en: "No pending proposal of yours to withdraw",
      es: "No tienes ninguna propuesta pendiente que retirar",
    });

  await prisma.matchGame.updateMany({
    where: { id: game.id, proposedById: userId },
    data: { proposedStage: null, proposedById: null },
  });
}

// The non-proposing side declining just clears it — back to normal
// striking/picking, same as if nothing had been proposed.
export async function declineProposedStage(userId: string, matchId: string, gameNumber: number) {
  const game = await requireGame(matchId, gameNumber);
  if (!game.proposedById)
    throw new LocalizedError({
      en: "No pending proposal to decline",
      es: "No hay propuesta pendiente que rechazar",
    });
  if (game.proposedById === userId)
    throw new LocalizedError({
      en: "You can't decline your own proposal — withdraw it instead",
      es: "No puedes rechazar tu propia propuesta — retírala",
    });

  await prisma.matchGame.updateMany({
    where: { id: game.id, proposedById: game.proposedById },
    data: { proposedStage: null, proposedById: null },
  });
}

export async function acceptProposedStage(userId: string, matchId: string, gameNumber: number) {
  const game = await requireGame(matchId, gameNumber);
  if (game.finalStage)
    throw new LocalizedError({
      en: "Stage already decided",
      es: "El escenario ya está decidido",
    });
  if (!game.proposedById)
    throw new LocalizedError({
      en: "No pending proposal to accept",
      es: "No hay propuesta pendiente que aceptar",
    });
  if (game.proposedById === userId)
    throw new LocalizedError({
      en: "You can't accept your own proposal",
      es: "No puedes aceptar tu propia propuesta",
    });
  // The other side may have struck the proposed stage in the race between
  // proposing and accepting — re-check rather than trusting the stale value.
  if (!game.stagesRemaining.includes(game.proposedStage!)) {
    throw new LocalizedError({
      en: "That stage isn't available anymore — ask for a new proposal",
      es: "Ese escenario ya no está disponible — pide una nueva propuesta",
    });
  }

  // turnStartedAt anchors the report clock, same as a normal pick.
  await prisma.matchGame.updateMany({
    where: { id: game.id, finalStage: null, proposedById: game.proposedById },
    data: { finalStage: game.proposedStage, proposedStage: null, proposedById: null, turnStartedAt: new Date() },
  });
}

type ReportOutcome =
  | { type: "reported"; opponentId: string; reporterId: string }
  // Conflicting second report — the game is contested (players reconcile),
  // NOT yet a mod dispute.
  | { type: "contested"; player1Id: string; player2Id: string }
  // A player re-confirmed their claim in a contested game; nothing else
  // changed, so no notification needed.
  | { type: "confirmed" }
  | { type: "disputed"; player1Id: string; player2Id: string; setDecidedDespiteDispute: boolean }
  | { type: "game_won"; player1Id: string; player2Id: string; nextGameNumber: number }
  | { type: "set_confirmed"; player1Id: string; player2Id: string };

export async function reportGameResult(userId: string, matchId: string, gameNumber: number, won: boolean) {
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  requireParticipant(match, userId);

  const outcome = await withTransientRetry(() =>
    prisma.$transaction<ReportOutcome>(async (tx) => {
      const game = await tx.matchGame.findUnique({
        where: { matchId_gameNumber: { matchId, gameNumber } },
      });
      if (!game) throw new LocalizedError({ en: "Game not found", es: "Juego no encontrado" });
      if (!game.finalStage)
        throw new LocalizedError({
          en: "Pick a stage before reporting a result",
          es: "Elige un escenario antes de reportar un resultado",
        });
      if (game.winnerId)
        throw new LocalizedError({
          en: "This game is already decided",
          es: "Este juego ya está decidido",
        });

      const opponentId = match.player1Id === userId ? match.player2Id : match.player1Id;
      const winnerId = won ? userId : opponentId;

      // First report of the game — nothing to reconcile yet.
      if (!game.reportedById) {
        await tx.matchGame.update({
          where: { id: game.id },
          data: { reportedWinnerId: winnerId, reportedById: userId, reportedAt: new Date() },
        });
        return { type: "reported", opponentId, reporterId: userId };
      }

      // Once a game's been escalated, reports no longer apply — it resolves
      // via dispute resolution (or a mod's ruling) instead.
      if (game.disputeRequestedAt)
        throw new LocalizedError({
          en: "This game is already being reviewed by a mod",
          es: "Este juego ya lo está revisando un moderador",
        });

      // The first reporter re-clicking while the opponent still hasn't
      // reported is a duplicate, not a reconciliation.
      if (game.reportedById === userId && !game.secondReportById) {
        throw new LocalizedError({
          en: "You already reported this game",
          es: "Ya reportaste este juego",
        });
      }

      const myStoredClaim = game.reportedById === userId ? game.reportedWinnerId : game.secondReportWinnerId;

      // Opponent's first report: agree → the game's decided; disagree → the
      // game becomes contested (players confirm/dispute among themselves)
      // rather than a mod dispute.
      if (!game.secondReportById) {
        if (game.reportedWinnerId === winnerId) {
          await tx.matchGame.update({
            where: { id: game.id },
            data: {
              secondReportWinnerId: winnerId,
              secondReportById: userId,
              secondReportAt: new Date(),
              winnerId,
            },
          });

          const setWinnerId = await progressSet(tx, match, gameNumber, winnerId);
          return setWinnerId
            ? { type: "set_confirmed", player1Id: match.player1Id, player2Id: match.player2Id }
            : {
                type: "game_won",
                player1Id: match.player1Id,
                player2Id: match.player2Id,
                nextGameNumber: gameNumber + 1,
              };
        }

        // A per-game disagreement used to flip the whole game straight to a
        // mod queue (listDisputedGames) on the spot. Now the game is just
        // contested: each player gets asked to re-confirm their claim (or
        // dispute it), so most disagreements get sorted out between the
        // players themselves. The first reporter's claimed winner is still
        // used as a working assumption for the next game's stage-strike
        // order only, so one contested game doesn't freeze the set; the game
        // itself stays unresolved (winnerId null) until the players agree or
        // it's escalated.
        await tx.matchGame.update({
          where: { id: game.id },
          data: { secondReportWinnerId: winnerId, secondReportById: userId, secondReportAt: new Date() },
        });
        await progressSet(tx, match, gameNumber, game.reportedWinnerId!);
        return { type: "contested", player1Id: match.player1Id, player2Id: match.player2Id };
      }

      // Contested game (both reported, disagreed, not yet escalated): a
      // re-click matching the player's own stored claim is a confirmation;
      // the game resolves immediately if a player changes their claim to
      // match the opponent's.
      if (winnerId === myStoredClaim) {
        if (game.reportedById === userId) {
          await tx.matchGame.update({
            where: { id: game.id },
            data: { reporterConfirmedAt: new Date() },
          });
        } else {
          await tx.matchGame.update({
            where: { id: game.id },
            data: { secondReporterConfirmedAt: new Date() },
          });
        }
        const otherConfirmed = game.reportedById === userId ? game.secondReporterConfirmedAt : game.reporterConfirmedAt;
        if (!otherConfirmed) return { type: "confirmed" };

        // Both sides re-confirmed their conflicting claims — now it's a real
        // dispute for a mod to review.
        return {
          type: "disputed",
          ...(await escalateContestedGame(tx, match, game.id, gameNumber)),
        };
      }

      // Changed their claim: it now matches the opponent's, so the game is
      // decided in that player's favor.
      if (game.reportedById === userId) {
        await tx.matchGame.update({
          where: { id: game.id },
          data: { reportedWinnerId: winnerId, reportedAt: new Date(), winnerId },
        });
      } else {
        await tx.matchGame.update({
          where: { id: game.id },
          data: { secondReportWinnerId: winnerId, secondReportAt: new Date(), winnerId },
        });
      }

      const setWinnerId = await progressSet(tx, match, gameNumber, winnerId);
      return setWinnerId
        ? { type: "set_confirmed", player1Id: match.player1Id, player2Id: match.player2Id }
        : {
            type: "game_won",
            player1Id: match.player1Id,
            player2Id: match.player2Id,
            nextGameNumber: gameNumber + 1,
          };
    }, TX_OPTIONS),
  );

  await notifyReportOutcome(outcome, gameNumber);
}

// Marks a contested game as under mod review and stamps the match's
// disputeReason — shared by both escalation triggers: both sides re-
// confirming their conflicting claims inside reportGameResult, and the
// lobby's "Dispute this game" button via escalateGameDispute below.
async function escalateContestedGame(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string },
  gameId: string,
  gameNumber: number,
) {
  await tx.matchGame.update({
    where: { id: gameId },
    data: { disputeRequestedAt: new Date() },
  });
  await tx.ratingMatch.update({
    where: { id: match.id },
    data: { disputeReason: `Disagreement on game ${gameNumber}'s winner` },
  });
  const games = await tx.matchGame.findMany({ where: { matchId: match.id } });
  return {
    player1Id: match.player1Id,
    player2Id: match.player2Id,
    setDecidedDespiteDispute: !!getSetWinnerId(tallySetWins(games)),
  };
}

// The "Dispute this game" button on a contested game in the lobby — skips
// the re-confirmation step and escalates straight to mod review.
export async function escalateGameDispute(userId: string, matchId: string, gameNumber: number) {
  const result = await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      const match = await tx.ratingMatch.findUnique({ where: { id: matchId } });
      if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
      requireParticipant(match, userId);
      const game = await tx.matchGame.findUnique({
        where: { matchId_gameNumber: { matchId, gameNumber } },
      });
      if (!game) throw new LocalizedError({ en: "Game not found", es: "Juego no encontrado" });
      if (game.winnerId)
        throw new LocalizedError({
          en: "This game is already decided",
          es: "Este juego ya está decidido",
        });
      if (!game.secondReportById)
        throw new LocalizedError({
          en: "This game isn't contested",
          es: "Este juego no está en disputa",
        });
      if (game.disputeRequestedAt) return null; // already under review — no-op
      return escalateContestedGame(tx, match, game.id, gameNumber);
    }, TX_OPTIONS),
  );
  if (result) {
    await notifyDisputeEscalated(result.player1Id, result.player2Id, gameNumber, result.setDecidedDespiteDispute);
  }
}

// Disputes and a fresh report both get a DM — the report reminder exists
// so a player who's just genuinely forgotten to open the site gets nudged
// before the no-report timeout charges them a no-show, rather than the
// other side being stuck waiting with no idea whether the opponent even
// saw it. A conflicting second report (contested) DMs both sides with the
// confirm-or-dispute prompt but NOT the mods — mods only get pinged once
// the game is actually escalated. game_won/set_confirmed stay unannounced
// — nothing time-sensitive there, players already see it in the lobby.
async function notifyReportOutcome(outcome: ReportOutcome, gameNumber: number) {
  if (outcome.type === "reported") {
    const [opponent, reporter] = await Promise.all([
      prisma.user.findUnique({
        where: { id: outcome.opponentId },
        select: { discordId: true, notificationsDisabled: true },
      }),
      prisma.user.findUnique({ where: { id: outcome.reporterId }, select: { username: true } }),
    ]);
    if (opponent && reporter && isNotificationEnabled(opponent, "DM_MATCH_REPORTS")) {
      await sendDiscordDM(
        opponent.discordId,
        `⏱️ ${reporter.username} reported game ${gameNumber}'s result. Confirm or dispute it in the Lobby — if you don't respond within ${REPORT_TIMEOUT_MS / 60_000} minutes it auto-confirms and you're charged a no-show.`,
      );
    }
    return;
  }
  if (outcome.type === "contested") {
    const [p1, p2] = await Promise.all([
      prisma.user.findUnique({
        where: { id: outcome.player1Id },
        select: { discordId: true, username: true, notificationsDisabled: true },
      }),
      prisma.user.findUnique({
        where: { id: outcome.player2Id },
        select: { discordId: true, username: true, notificationsDisabled: true },
      }),
    ]);
    if (!p1 || !p2) return;
    await Promise.all([
      isNotificationEnabled(p1, "DM_MATCH_REPORTS") &&
        sendDiscordDM(
          p1.discordId,
          `⚠️ You and ${p2.username} reported different results for game ${gameNumber}. Open the Lobby and re-confirm your result, or dispute it for a mod to review.`,
        ),
      isNotificationEnabled(p2, "DM_MATCH_REPORTS") &&
        sendDiscordDM(
          p2.discordId,
          `⚠️ You and ${p1.username} reported different results for game ${gameNumber}. Open the Lobby and re-confirm your result, or dispute it for a mod to review.`,
        ),
    ]);
    return;
  }
  if (outcome.type !== "disputed") return;
  await notifyDisputeEscalated(outcome.player1Id, outcome.player2Id, gameNumber, outcome.setDecidedDespiteDispute);
}

async function notifyDisputeEscalated(
  player1Id: string,
  player2Id: string,
  gameNumber: number,
  setDecidedDespiteDispute: boolean,
) {
  const [p1, p2] = await Promise.all([
    prisma.user.findUnique({
      where: { id: player1Id },
      select: { discordId: true, username: true, notificationsDisabled: true },
    }),
    prisma.user.findUnique({
      where: { id: player2Id },
      select: { discordId: true, username: true, notificationsDisabled: true },
    }),
  ]);
  if (!p1 || !p2) return;

  const continuation = setDecidedDespiteDispute
    ? " Your set is already decided by the other games either way, so this won't change the result."
    : " The set continues in the meantime — head to the lobby.";
  const mods = await prisma.user.findMany({
    where: { role: { in: [UserRole.MOD, UserRole.ADMIN] } },
    select: { discordId: true },
  });
  await Promise.all([
    isNotificationEnabled(p1, "DM_DISPUTES") &&
      sendDiscordDM(
        p1.discordId,
        `⚠️ You and ${p2.username} reported different results for game ${gameNumber} — a mod will review it.${continuation}`,
      ),
    isNotificationEnabled(p2, "DM_DISPUTES") &&
      sendDiscordDM(
        p2.discordId,
        `⚠️ You and ${p1.username} reported different results for game ${gameNumber} — a mod will review it.${continuation}`,
      ),
    ...mods.map((mod) =>
      sendDiscordDM(
        mod.discordId,
        `🚩 New dispute: ${p1.username} vs ${p2.username}, game ${gameNumber} — check /admin/disputes.`,
      ),
    ),
  ]);
}

// Called by the cron finalizer for a PENDING_REPORT match past its deadline
// — a coarse backstop for whenever the lazy autoResolveStaleGameReport above
// never got a chance to run (nobody loaded the match page during the live
// 5-minute window). If the current game has one player's report sitting
// unconfirmed, accept it and forfeit the WHOLE match to them, same as the
// lazy path — the reporting player did their part, so the match shouldn't
// just silently expire with no consequence for whoever ghosted.
export async function autoConfirmStaleGameReport(
  match: { id: string; player1Id: string; player2Id: string },
  now: Date,
): Promise<{ nonReporterId: string; reporterId: string; gameNumber: number } | null> {
  // secondReportById: null — a game the opponent already contested (or one
  // escalated to mods) must never be auto-confirmed off the first reporter's
  // claim; those are exactly the games that need the players (or a mod) to
  // settle them.
  const hangingGame = await prisma.matchGame.findFirst({
    where: { matchId: match.id, winnerId: null, reportedById: { not: null }, secondReportById: null },
    orderBy: { gameNumber: "desc" },
  });
  if (!hangingGame?.reportedWinnerId || !hangingGame.reportedById) return null;

  const reportedWinnerId = hangingGame.reportedWinnerId;
  const nonReporterId = hangingGame.reportedById === match.player1Id ? match.player2Id : match.player1Id;

  const claimed = await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      // Atomic claim on the MATCH itself now that this decides the whole
      // set — the cron finalizer can overlap with itself (a slow run still
      // in flight when the next scheduled one starts) or run alongside a
      // lazy autoResolve* triggered by someone loading the lobby. Without
      // this, two callers racing on the same match would both see
      // reportedWinnerId: null, both "win", and both fire applyEloAndConfirm
      // — duplicate rating changes and duplicate mod DMs for one event. The
      // conditional updateMany makes only the first one actually claim it.
      const claim = await tx.ratingMatch.updateMany({
        where: { id: match.id, reportedWinnerId: null },
        data: { reportedWinnerId, reportedById: reportedWinnerId, reportedAt: now },
      });
      if (claim.count === 0) return false;
      await tx.matchGame.updateMany({
        where: { id: hangingGame.id, winnerId: null },
        data: { winnerId: reportedWinnerId },
      });
      await applyEloAndConfirm(tx, match, reportedWinnerId, ConfirmationMethod.AUTO_TIMEOUT, null);
      await applyTimeoutCooldown(tx, nonReporterId, now);
      return true;
    }, TX_OPTIONS),
  );
  if (!claimed) return null;

  return { nonReporterId, reporterId: hangingGame.reportedById, gameNumber: hangingGame.gameNumber };
}

// Called by the cron finalizer for a PENDING_REPORT match past its deadline
// that autoConfirmStaleGameReport didn't handle (no hanging report to
// accept) — e.g. a player already up 1-0 or 2-0 just stopped bothering to
// keep locking in characters once their opponent vanished, so no further
// game ever got far enough to report. Rather than letting a set that's
// entirely one-sided so far expire with no impact for either side, award it
// to whoever has confirmed wins when the other side has none at all — a
// genuinely contested score (both sides with at least one win, or neither)
// is left alone to expire as before, since there's no clear winner to hand
// it to.
export async function closeOutUnansweredLead(
  match: { id: string; player1Id: string; player2Id: string },
  now: Date,
): Promise<{ winnerId: string; loserId: string } | null> {
  const games = await prisma.matchGame.findMany({ where: { matchId: match.id }, select: { winnerId: true } });
  const wins = tallySetWins(games);
  const p1Wins = wins[match.player1Id] ?? 0;
  const p2Wins = wins[match.player2Id] ?? 0;

  // If the current game has a conflicting second report (contested, or
  // escalated to mods), neither side "vanished" — both already reported on
  // the unresolved game, and awarding the set to whoever's ahead would
  // quietly override that disagreement. Leave it for the mods instead.
  const unresolvedContest = await prisma.matchGame.findFirst({
    where: { matchId: match.id, winnerId: null, secondReportById: { not: null } },
    select: { id: true },
  });
  if (unresolvedContest) return null;

  const winnerId = p1Wins > 0 && p2Wins === 0 ? match.player1Id : p2Wins > 0 && p1Wins === 0 ? match.player2Id : null;
  if (!winnerId) return null;
  const loserId = winnerId === match.player1Id ? match.player2Id : match.player1Id;

  const claimed = await withTransientRetry(() =>
    prisma.$transaction(async (tx) => {
      // Same overlap risk as autoConfirmStaleGameReport above, plus one more:
      // if a concurrent autoConfirmStaleGameReport call won the race on this
      // same match first, it bumps expiresAt into the future (the set isn't
      // over, just progressing) and returns null to its own caller — which
      // then falls through to closeOutUnansweredLead here. reportedWinnerId
      // alone wouldn't catch that (autoConfirm never touches it), so also
      // require expiresAt to still be <= now: if it's been pushed out, this
      // match was already handled and there's nothing left to close out.
      const claim = await tx.ratingMatch.updateMany({
        where: { id: match.id, reportedWinnerId: null, expiresAt: { lte: now } },
        data: { reportedWinnerId: winnerId, reportedById: winnerId, reportedAt: now },
      });
      if (claim.count === 0) return false;
      await applyEloAndConfirm(tx, match, winnerId, ConfirmationMethod.AUTO_TIMEOUT, null);
      await applyTimeoutCooldown(tx, loserId, now);
      return true;
    }, TX_OPTIONS),
  );
  if (!claimed) return null;

  return { winnerId, loserId };
}

// Only counts games with a settled winnerId, so a still-disputed game
// (winnerId left null on purpose) never contributes to either side's tally.
export function tallySetWins(games: { winnerId: string | null }[]) {
  const wins: Record<string, number> = {};
  for (const g of games) {
    if (g.winnerId) wins[g.winnerId] = (wins[g.winnerId] ?? 0) + 1;
  }
  return wins;
}

function getSetWinnerId(wins: Record<string, number>) {
  return Object.entries(wins).find(([, count]) => count >= GAMES_TO_WIN)?.[0];
}

async function progressSet(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string; mode: MatchMode },
  decidedGameNumber: number,
  gameWinnerId: string,
  confirmationMethod: ConfirmationMethod = ConfirmationMethod.SELF_CONFIRMED,
): Promise<string | null> {
  // A pending mutual-cancel request (see requestMutualCancel) only reflects
  // consent at the moment it was made. Without this, a request from early in
  // the set — made and then declined, with play continuing normally — stays
  // "live" forever and can be accepted by the other side well after the
  // fact. Real incident: a player asked to cancel at the very start, the
  // opponent said no and they played the set out, the asker won 3-1, and the
  // opponent later accepted the stale request to void the result instead of
  // the loss standing. Clearing both sides here (a game just got decided)
  // means cancelling past this point needs a fresh, contemporaneous ask.
  await tx.ratingMatch.update({
    where: { id: match.id },
    data: { player1CancelRequestedAt: null, player2CancelRequestedAt: null },
  });

  const games = await tx.matchGame.findMany({ where: { matchId: match.id } });
  const setWinnerId = getSetWinnerId(tallySetWins(games));
  if (setWinnerId) {
    await tx.ratingMatch.update({
      where: { id: match.id },
      data: { reportedWinnerId: setWinnerId, reportedById: setWinnerId, reportedAt: new Date() },
    });
    await applyEloAndConfirm(tx, match, setWinnerId, confirmationMethod, {
      winnerId: setWinnerId,
      reporterId: setWinnerId,
    });
    return setWinnerId;
  }

  // Reachable when the game that would've decided the set (e.g. game 3 of a
  // BO3) is itself disputed — nobody has 2 confirmed wins yet, but there's
  // no game left to play either. Nothing to create; just wait for a mod to
  // resolve the disputed game via resolveDisputedGame.
  if (decidedGameNumber >= MAX_GAMES) return null;

  const nextGameNumber = decidedGameNumber + 1;
  // Guards against a real incident: a mod clearing an earlier game's winner
  // via adminSetGameWinner (e.g. to let a disputed game be replayed) doesn't
  // touch whatever later game already got created off the old outcome — so
  // re-deciding that earlier game here would otherwise crash on the
  // [matchId, gameNumber] unique constraint. If the next game's already
  // there, don't duplicate it — but realign its seats now that the real
  // winner is known (it may have been created off the first reporter's
  // working assumption while this game was still contested).
  if (games.some((g) => g.gameNumber === nextGameNumber)) {
    await realignNextGameActors(tx, match, decidedGameNumber, gameWinnerId);
    return null;
  }

  const loserId = gameWinnerId === match.player1Id ? match.player2Id : match.player1Id;
  await tx.matchGame.create({
    data: {
      matchId: match.id,
      gameNumber: nextGameNumber,
      actorAId: gameWinnerId, // previous game's winner strikes first
      actorAStrikes: STRIKING_STAGES ? 3 : 0,
      actorBId: loserId,
      actorBStrikes: 0,
      stagesRemaining: [...COUNTERPICK_STAGES],
      characterPickDeadline: new Date(Date.now() + CHARACTER_TIMEOUT_MS),
      // Re-drawn per game, not once per set: a fighter you cannot play costs
      // one game instead of the whole thing.
      ...randittoSeats(match.mode),
    },
  });
  return null;
}

// When a game's result is settled after the next game was already created,
// that next game may still carry the seats it got when it was made off the
// first reporter's claim as a working assumption while the game was
// contested (see progressSet). The set records the real winner, but the
// wrong player would otherwise strike first and lock in their character
// first in the next game. Only safe to re-seat while the game is untouched:
// once characters are locked in or stages struck, that activity happened
// under the old assignment and can't be re-attributed.
export async function realignNextGameActors(
  tx: Prisma.TransactionClient,
  match: { id: string; player1Id: string; player2Id: string },
  decidedGameNumber: number,
  gameWinnerId: string,
) {
  const nextGameNumber = decidedGameNumber + 1;
  const nextGame = await tx.matchGame.findUnique({
    where: { matchId_gameNumber: { matchId: match.id, gameNumber: nextGameNumber } },
  });
  if (!nextGame) return;

  const loserId = gameWinnerId === match.player1Id ? match.player2Id : match.player1Id;
  if (nextGame.actorAId === gameWinnerId && nextGame.actorBId === loserId) return; // already aligned

  const untouched =
    nextGame.actorACharacter === null &&
    nextGame.actorBCharacter === null &&
    nextGame.struckStages.length === 0 &&
    nextGame.finalStage === null;
  if (!untouched) return;

  await tx.matchGame.update({
    where: { id: nextGame.id },
    data: { actorAId: gameWinnerId, actorBId: loserId },
  });
}

/**
 * The columns a new game starts with when the queue decides them.
 *
 * Randitto and the modes like it skip the pick and strike phases entirely:
 * the fighters come from Smash's own Random option, which the players press
 * themselves, and the stage is fixed. Writing the stage and zeroing the
 * strike allowances at creation is what lets those phases be skipped without
 * each of them learning about the mode — actorForStrike returns null once the
 * allowances are spent, so the set opens straight on the reporting step.
 *
 * Characters stay null on purpose: the game rolled them, not the site, so
 * there is nothing truthful to record.
 */
function randittoSeats(mode: MatchMode) {
  if (mode !== MatchMode.RANDITTO) return {};
  return { finalStage: RANDITTO_STAGE, actorAStrikes: 0, actorBStrikes: 0, turnStartedAt: new Date() };
}
