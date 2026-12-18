"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, Dices, ExternalLink, FlaskConical, MapPin, Radio } from "lucide-react";
import type { MatchFeedEntry } from "@/lib/match-feed";
import type { Lang } from "@/lib/i18n";
import { CharacterIcon } from "@/components/character-icon";
import { RankBadge } from "@/components/rank-badge";
import { LocalTime } from "@/components/local-time";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { formatTrackRating } from "@/lib/rating-format";
import { isRatingVisible } from "@/lib/rank-tier";
import { displayRating, trackFor, type RatingTrack } from "@/lib/rating-track";
import {
  STATUS_LABEL,
  STATUS_VARIANT,
  getUnfinishedGame,
  isSetLive,
  type FeedPlayer,
  type SerializedSetEntry,
  type UnfinishedGame,
} from "@/lib/set-entry";
import { useLiveStreamSelection } from "@/components/live-streams/selection";
import { StreamPlatformIcon } from "@/components/live-streams/platform-icon";
import { StreamVodEmbed } from "@/components/stream-vod-embed";
import { streamPlatformName, streamVodWatchUrl, type LiveStreamInfo } from "@/lib/stream-links";
import type { MatchStreamSummary } from "@/lib/players";
import { tr } from "@/lib/lang";
import { USES_REGIONS } from "@/lib/site";

// Expandable feed row. The collapsed header summarizes the set (both
// players, current score, status); clicking anywhere except the player-name
// links reveals the per-game progress underneath, in the same compact
// scoreboard style as a profile's match history. Rows with no games yet
// still open — they just say the set hasn't started. The footer carries the
// status line and, above it, a live line with one button per streaming side and
// platform — the platform mark plus the channel name — that drives the pinned
// player at the top of the page. In-progress sets that nobody is streaming get
// a green left-edge accent so scanners notice them among the finished rows.
export function SetRow({
  entry,
  lang,
  viewerIsModerator = false,
  parentHost,
}: {
  entry: SerializedSetEntry;
  lang: Lang;
  viewerIsModerator?: boolean;
  /** Hostname Twitch's VOD iframe requires as its `parent` query param. */
  parentHost: string;
}) {
  const [open, setOpen] = useState(false);
  const label = STATUS_LABEL[entry.status];
  const decidedGames = entry.games.filter((g) => g.winnerId !== null);
  const unfinishedGame = getUnfinishedGame(entry);
  const hasGames = decidedGames.length > 0 || unfinishedGame !== null;
  const unstreamedInProgress = !entry.hasLiveStreamer && isSetLive(entry.status);
  // Each side is rated on its own track — a set can be practice for one player
  // and ranked for the other — so the number under each name comes from that
  // side's track rather than the match's mode alone.
  const player1Track = trackFor(entry.mode, entry.player1IsPracticing);
  const player2Track = trackFor(entry.mode, entry.player2IsPracticing);
  // Only resolved VODs can be replayed; a captured stream whose broadcast is
  // still being written (or never archived) has no vodId yet.
  const vodStreams = (entry.streams ?? []).filter((s): s is MatchStreamSummary & { vodId: string } => s.vodId !== null);

  return (
    <Card className={cn("relative overflow-hidden py-0", entry.hasLiveStreamer && "border-red-500/30")}>
      {unstreamedInProgress && (
        <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 w-1 bg-emerald-500" />
      )}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((prev) => !prev);
          }
        }}
        className={cn("cursor-pointer outline-none select-none", open && "bg-muted/30")}
      >
        {/* On phones each player gets its own line with the score held to the
            right of both; squeezing two mirrored sides and the score into one
            line left no room for the names. From sm up the mirrored
            scoreboard is back. */}
        <div className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1.5 px-3 py-2.5 sm:flex sm:items-center sm:gap-3 sm:px-4">
          <Side
            player={entry.player1}
            align="left"
            viewerIsModerator={viewerIsModerator}
            className="col-start-1 row-start-1"
            lang={lang}
            track={player1Track}
          />

          <div className="col-start-2 row-span-2 row-start-1 flex shrink-0 flex-col items-center gap-1">
            <span className="text-base leading-none font-semibold tabular-nums">
              {entry.wins.player1}–{entry.wins.player2}
            </span>
            <ChevronDown
              aria-hidden
              className={cn("size-3.5 text-muted-foreground transition-transform", open && "rotate-180")}
            />
          </div>

          <Side
            player={entry.player2}
            align="right"
            viewerIsModerator={viewerIsModerator}
            className="col-start-1 row-start-2"
            lang={lang}
            track={player2Track}
          />
        </div>

        {/* Live line: one button per streaming side and platform — the
            platform mark + channel name — sitting above the status divider. */}
        {entry.hasLiveStreamer && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3 pb-2.5 sm:px-4">
            {[entry.player1, entry.player2].flatMap((player) =>
              (player.liveStreams ?? []).map((stream) => (
                <OpenStreamButton
                  key={`${player.id}:${stream.platform}`}
                  player={player}
                  stream={stream}
                  matchId={entry.id}
                  lang={lang}
                />
              )),
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-1.5 text-xs text-muted-foreground sm:px-4">
          <span className="flex min-w-0 items-center gap-1.5">
            <Badge variant={STATUS_VARIANT[entry.status] ?? "outline"} className="shrink-0 px-1.5 py-0 text-[10px]">
              {label?.[lang]}
            </Badge>
            {/* Named rather than left to inference: a randitto set shows
                fighters neither player chose and a rating that did not move,
                which reads as a bug to anyone watching without being told. */}
            {entry.mode === "RANDITTO" && (
              <Badge variant="outline" className="flex shrink-0 items-center gap-1 px-1.5 py-0 text-[10px]">
                <Dices className="size-2.5" />
                Randitto
              </Badge>
            )}
            {entry.hasLiveStreamer && (
              <span className="flex shrink-0 items-center gap-1 font-medium text-red-500">
                <Radio className="size-3" />
                {tr(lang, { en: "Live", es: "En vivo" })}
              </span>
            )}
          </span>
          <span className="shrink-0 tabular-nums">
            <LocalTime iso={entry.createdAt} />
          </span>
        </div>
      </div>

      {open && (
        <div className="border-t border-border px-3 py-3 sm:px-4">
          {hasGames ? (
            <>
              <div className="flex flex-col gap-1.5">
                {decidedGames.map((game) => (
                  <GameLine key={game.gameNumber} entry={entry} game={game} lang={lang} />
                ))}
              </div>
              {unfinishedGame && (
                <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      unfinishedGame.inProgress ? "bg-muted-foreground/60" : "border border-muted-foreground/40",
                    )}
                  />
                  {unfinishedGameLabel(unfinishedGame, lang)}
                </p>
              )}
            </>
          ) : (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />
              {tr(lang, {
                en: "No games played yet — this set hasn't started.",
                es: "Aún no se ha jugado ningún juego — esta partida no ha empezado.",
              })}
            </p>
          )}

          {vodStreams.length > 0 && (
            <div className="mt-3 flex flex-col gap-3 border-t border-border/60 pt-3">
              <p className="text-xs font-medium text-muted-foreground">
                {tr(lang, { en: "Replays", es: "Repeticiones" })}
              </p>
              {vodStreams.map((stream) => {
                // Each side can have its own captured stream, so both are listed
                // — the set is the same, but each player's point of view isn't.
                const streamer = stream.userId === entry.player1.id ? entry.player1 : entry.player2;
                const platformName = streamPlatformName(stream.platform);
                const replayUrl = streamVodWatchUrl(stream.platform, stream.vodId, stream.vodOffsetSeconds);
                return (
                  <div key={stream.userId} className="rounded-lg border border-border bg-card p-3">
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <span className="flex items-center gap-1.5 text-xs font-medium">
                        <StreamPlatformIcon
                          platform={stream.platform}
                          className={cn("size-3.5", stream.platform === "twitch" ? "text-[#9146FF]" : "text-red-600")}
                        />
                        {tr(lang, {
                          en: `${streamer.username}'s stream`,
                          es: `Stream de ${streamer.username}`,
                        })}
                      </span>
                      <a
                        href={replayUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={cn(
                          "flex items-center gap-1 text-xs font-medium hover:underline",
                          stream.platform === "twitch" ? "text-[#9146FF]" : "text-red-600",
                        )}
                      >
                        {tr(lang, { en: `Watch on ${platformName}`, es: `Ver en ${platformName}` })}
                        <ExternalLink className="size-3" aria-hidden />
                      </a>
                    </div>
                    <div className="mt-2">
                      <StreamVodEmbed
                        platform={stream.platform}
                        videoId={stream.vodId}
                        offsetSeconds={stream.vodOffsetSeconds ?? 0}
                        parentHost={parentHost}
                        title={tr(lang, {
                          en: `${streamer.username}'s ${platformName} replay`,
                          es: `Repetición de ${streamer.username} en ${platformName}`,
                        })}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

// Copy for the set's undecided game. Only a set that's still live gets the
// running "in progress" line; one that ended with the game still open — a
// surrender/forfeit, a cancellation, an expiry — says so instead of claiming
// a clock is still running on a finished set.
function unfinishedGameLabel({ gameNumber, inProgress }: UnfinishedGame, lang: Lang) {
  if (inProgress) {
    return tr(lang, {
      en: `Game ${gameNumber} in progress…`,
      es: `Juego ${gameNumber} en curso…`,
    });
  }
  return tr(lang, {
    en: `Game ${gameNumber} — not finished`,
    es: `Juego ${gameNumber} — sin terminar`,
  });
}

// Streams a side's channel in the pinned player: the platform mark plus the
// channel name, as a button rather than a link out — clicking selects the
// stream and scrolls back to the top so viewers stay on the page. Stops
// propagation so it doesn't also toggle the row open. Styled as a
// platform-coloured pill that fills in while this stream is the one embedded up
// top.
function OpenStreamButton({
  player,
  stream,
  matchId,
  lang,
}: {
  player: FeedPlayer;
  stream: LiveStreamInfo;
  matchId: string;
  lang: Lang;
}) {
  const { selection, select } = useLiveStreamSelection();
  const name = stream.displayName;
  const selected =
    selection?.matchId === matchId && selection?.playerId === player.id && selection?.platform === stream.platform;
  const palette =
    stream.platform === "twitch"
      ? {
          selected: "border-twitch bg-twitch text-white",
          idle: "border-twitch/50 text-twitch hover:border-twitch hover:bg-twitch/10",
        }
      : {
          selected: "border-red-600 bg-red-600 text-white",
          idle: "border-red-600/50 text-red-600 hover:border-red-600 hover:bg-red-600/10",
        };
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        select(matchId, player.id, stream.platform);
        window.scrollTo({ top: 0, behavior: "smooth" });
      }}
      onKeyDown={(event) => event.stopPropagation()}
      aria-pressed={selected}
      aria-label={`${tr(lang, { en: "Open stream", es: "Abrir stream" })}: ${name}`}
      className={cn(
        "inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium transition-colors",
        selected ? palette.selected : palette.idle,
      )}
    >
      <StreamPlatformIcon platform={stream.platform} className="size-3.5 shrink-0" />
      <span className="truncate">{name}</span>
    </button>
  );
}

// One side of the set: character, the username with its rating tier, and the
// rating/region line. Mirrored only from sm up — on phones both sides stack
// left-aligned, where a mirrored second row would read as a separate column
// rather than the opponent across the score. The tier badge follows the name on
// phones, and sits on the inside (toward the score) from sm up.
function Side({
  player,
  align,
  viewerIsModerator = false,
  className,
  lang,
  track,
}: {
  player: FeedPlayer;
  align: "left" | "right";
  viewerIsModerator?: boolean;
  className?: string;
  lang: Lang;
  /** Which ladder this side of the set is rated on, and so which number to show. */
  track: RatingTrack;
}) {
  const isRight = align === "right";
  // Randitto reads off a different ladder and nobody picked their fighter.
  const randitto = track === "randitto";
  // A provisional player's rating isn't public (see isRatingVisible) — the
  // feed would otherwise be the easiest place to read a brand-new player's
  // number off. Moderators keep seeing it. The tier badge beside the name
  // already carries PROVISIONAL_LABEL for them, so the number line drops the
  // word rather than repeating it.
  // The track decides both the number and whether it is public yet: practice
  // sets move the practice rating, randitto its own, so gating either on the
  // main ladder's set count would disclose the wrong number.
  const shown = displayRating(player, track);
  const ratingVisible = isRatingVisible(shown.gamesPlayed, viewerIsModerator);
  return (
    <div className={cn("flex min-w-0 flex-1 items-center gap-2", isRight && "sm:flex-row-reverse", className)}>
      {/* The fighter icon says "this is what they play". In randitto it was
          handed to them, so showing it claims something untrue about the
          player — a question mark says the site is not telling you. */}
      {randitto ? (
        <span
          aria-hidden
          className="flex size-7 shrink-0 items-center justify-center rounded-full border border-dashed border-border text-xs font-medium text-muted-foreground"
        >
          ?
        </span>
      ) : player.currentCharacter ? (
        <CharacterIcon name={player.currentCharacter} size={28} />
      ) : (
        <span aria-hidden className="size-7 shrink-0 rounded-full border border-dashed border-border" />
      )}
      <Link
        href={`/players/${player.id}`}
        prefetch={false}
        onClick={(e) => e.stopPropagation()}
        title={player.username}
        className={cn(
          "flex min-w-0 flex-col rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
          isRight && "sm:items-end",
        )}
      >
        <span className={cn("flex min-w-0 items-center gap-1", isRight && "sm:justify-end")}>
          <span className="min-w-0 truncate font-medium">{player.username}</span>
          <RankBadge
            rating={shown.rating}
            gamesPlayed={shown.gamesPlayed}
            className={cn("px-1.5 py-0 text-[10px]", isRight && "sm:order-first")}
            lang={lang}
          />
        </span>
        <span
          className={cn("flex min-w-0 items-center gap-1 text-xs text-muted-foreground", isRight && "sm:justify-end")}
        >
          {ratingVisible && <span className="tabular-nums">{formatTrackRating(shown.rating, track)}</span>}
          {track === "practice" && (
            <Badge variant="outline" className="flex shrink-0 items-center gap-1 px-1.5 py-0 text-[10px]">
              <FlaskConical aria-hidden className="size-2.5" />
              {tr(lang, { en: "Practice", es: "Práctica" })}
            </Badge>
          )}
          {USES_REGIONS && player.region && (
            <span className="flex min-w-0 items-center gap-0.5">
              <MapPin className="size-3 shrink-0" />
              <span className="truncate">{player.region}</span>
            </span>
          )}
        </span>
      </Link>
    </div>
  );
}

// One finished game inside a set — reads left-to-right like the score line of
// a match-history entry: winner gets the check + solid text, loser is muted.
// The stage the game was played on sits under the game number when it was
// recorded (decided games always have one; still-in-progress games don't).
function GameLine({
  entry,
  game,
  lang,
}: {
  entry: SerializedSetEntry;
  game: MatchFeedEntry["games"][number];
  lang: Lang;
}) {
  const p1Won = game.winnerId === entry.player1.id;
  const p2Won = game.winnerId === entry.player2.id;
  const decided = p1Won || p2Won;
  // actorA/actorB are per-game and do NOT always line up with player1/player2:
  // from game 2 on, the previous game's winner strikes first as actor A. So
  // each side's character has to be looked up by actor id, not by column.
  const p1Character = game.actorAId === entry.player1.id ? game.actorACharacter : game.actorBCharacter;
  const p2Character = game.actorAId === entry.player2.id ? game.actorACharacter : game.actorBCharacter;

  return (
    <div className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-sm sm:gap-3 sm:px-3">
      <span className="flex w-14 shrink-0 flex-col sm:w-24">
        <span className="text-xs tabular-nums text-muted-foreground">
          {tr(lang, { en: `Game ${game.gameNumber}`, es: `Juego ${game.gameNumber}` })}
        </span>
        {game.finalStage && (
          <span title={game.finalStage} className="truncate text-[10px] leading-4 text-muted-foreground/60">
            {game.finalStage}
          </span>
        )}
      </span>

      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {p1Character ? (
          <CharacterIcon name={p1Character} size={18} />
        ) : (
          <span aria-hidden className="size-[18px] shrink-0 rounded-full border border-dashed border-border" />
        )}
        <span className={cn("truncate", p1Won ? "font-medium text-foreground" : "text-muted-foreground")}>
          {entry.player1.username}
        </span>
        {/* The W/L badges between the names already say who won each game, and
            on a phone the check costs the truncating username real width — so
            it's kept for sm and up only. */}
        {p1Won && <Check className="size-3.5 shrink-0 text-emerald-500 max-sm:hidden" aria-hidden />}
      </span>

      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
        {decided ? (
          <>
            <Badge variant={p1Won ? "success" : "destructive"} className="w-5 justify-center px-0 text-[10px]">
              {p1Won ? "W" : "L"}
            </Badge>
            <span aria-hidden>vs</span>
            <Badge variant={p2Won ? "success" : "destructive"} className="w-5 justify-center px-0 text-[10px]">
              {p2Won ? "W" : "L"}
            </Badge>
          </>
        ) : (
          <span aria-hidden>vs</span>
        )}
      </span>

      <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
        {p2Won && <Check className="size-3.5 shrink-0 text-emerald-500 max-sm:hidden" aria-hidden />}
        <span className={cn("truncate", p2Won ? "font-medium text-foreground" : "text-muted-foreground")}>
          {entry.player2.username}
        </span>
        {p2Character ? (
          <CharacterIcon name={p2Character} size={18} />
        ) : (
          <span aria-hidden className="size-[18px] shrink-0 rounded-full border border-dashed border-border" />
        )}
      </span>
    </div>
  );
}
