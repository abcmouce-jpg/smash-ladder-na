"use client";

import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { ExternalLink, Play } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CharacterIcon } from "@/components/character-icon";
import { LocalTime } from "@/components/local-time";
import { MatchChatLog } from "@/components/match-chat-log";
import { StreamPlatformIcon } from "@/components/live-streams/platform-icon";
import { StreamVodEmbed } from "@/components/stream-vod-embed";
import { cn } from "@/lib/utils";
import type { MatchHistoryCharacter, MatchHistoryEntryData, MatchStreamSummary } from "@/lib/players";
import { characterPickLabel } from "@/lib/characters";
import { formatRating, formatTrackRating } from "@/lib/rating-format";
import { trackFor } from "@/lib/rating-track";
import { streamPlatformName, streamVodWatchUrl } from "@/lib/stream-links";
import type { Lang } from "@/lib/i18n";
import { tr } from "@/lib/lang";
import { PROVISIONAL_LABEL } from "@/components/rank-badge";
import { MatchMode } from "@/generated/prisma/enums";

// The page hands this component the same entry getPlayerMatchHistory
// returns, except confirmedAt must be serialized to an ISO string first
// (Dates can't cross the server→client boundary).
export type SerializedMatchHistoryEntryData = Omit<MatchHistoryEntryData, "confirmedAt"> & {
  confirmedAt: string | null;
};

function ResultChip({ won }: { won: boolean }) {
  return (
    <span
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-lg text-xs font-semibold",
        won ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-destructive/10 text-destructive",
      )}
      aria-label={won ? "Win" : "Loss"}
    >
      {won ? "W" : "L"}
    </span>
  );
}

// Caps how many fighters of one side the summary line names before the rest
// collapse into a "+N" — a player who counterpicked every game shouldn't be
// able to push the opponent's name off the row.
const MAX_CHARACTERS_SHOWN = 3;

// One side's characters, each as its stock icon plus the fighter's name — at
// this size the icons alone aren't enough to tell similar-looking fighters
// apart. Same icon+name pairing the Characters tab uses. A Mii carries its
// moveset code in the label ("Mii Brawler (1111)"); the icon still keys off the
// bare character name.
function CharacterGroup({ picks }: { picks: MatchHistoryCharacter[] }) {
  if (picks.length === 0) {
    // Keeps the "vs" from sliding left when this side never locked one in.
    return <span aria-hidden className="size-4 shrink-0" />;
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {picks.slice(0, MAX_CHARACTERS_SHOWN).map((pick) => (
        <span key={`${pick.character}|${pick.moveset ?? ""}`} className="flex min-w-0 items-center gap-1">
          <CharacterIcon name={pick.character} size={16} />
          <span className="truncate">{characterPickLabel(pick.character, pick.moveset)}</span>
        </span>
      ))}
      {picks.length > MAX_CHARACTERS_SHOWN && (
        <span className="shrink-0 tabular-nums">+{picks.length - MAX_CHARACTERS_SHOWN}</span>
      )}
    </span>
  );
}

// Character line: "your characters vs their characters", icons and names.
// Wraps rather than clips, so three long-ish names on a narrow phone still
// read in full instead of pushing the opponent's side out of view.
function CharactersLine({
  mine,
  theirs,
  lang = "en",
}: {
  mine: MatchHistoryCharacter[];
  theirs: MatchHistoryCharacter[];
  lang?: Lang;
}) {
  if (mine.length === 0 && theirs.length === 0) return null;
  return (
    <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
      <CharacterGroup picks={mine} />
      <span className="shrink-0 text-muted-foreground/60">{tr(lang, { en: "vs", es: "contra" })}</span>
      <CharacterGroup picks={theirs} />
    </span>
  );
}

// One confirmed match in the profile page's match-history list. The summary
// lines are clickable and open a details modal (same visual language as the
// confirm dialog) showing every game of the set — characters, stage, winner
// — plus the match's chat log when the viewer is allowed to see it. The
// result-correction / admin-override controls that live below the summary
// are passed through as `children` so the row's existing server-rendered
// actions keep working unchanged. Needs to be a Client Component because the
// modal's open state is local to this row.
export function MatchHistoryEntry({
  match,
  viewedPlayerName,
  parentHost,
  chatLogAction,
  canSeeHiddenRatings = false,
  children,
  lang = "en",
}: {
  match: SerializedMatchHistoryEntryData;
  /** Username of the player whose profile this is — labels their side of each game card. */
  viewedPlayerName: string;
  /** Hostname the Twitch replay iframe requires as its `parent` query param. */
  parentHost: string;
  /** Bound server action for loading the match's chat, when the viewer may see it. */
  chatLogAction?: ComponentProps<typeof MatchChatLog>["action"];
  /** Moderator override: show even the match's own hidden rating trail (see ratingRevealed). */
  canSeeHiddenRatings?: boolean;
  children?: ReactNode;
  lang?: Lang;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);

  // A set can have at most two captured streams (one per side), but only the
  // ones whose VOD has actually been resolved can be replayed — that's what the
  // row's "Play Replay" action and the modal's embeds both key off of.
  const vodStreams = (match.streams ?? []).filter((s): s is MatchStreamSummary & { vodId: string } => s.vodId !== null);
  const hasVod = vodStreams.length > 0;

  const { score, delta } = match;
  const hasScore = score.wins > 0 || score.losses > 0;
  // The match's own reveal flag decides this per match, not by the player's
  // current status: the opening sets of the active season stay hidden (and stay
  // hidden after they graduate), while earlier seasons and later matches show
  // their numbers. Moderators see everything. The arrow needs both ends; a
  // match with no post-rating recorded falls back to the bare delta rather than
  // drawing "1500 → null". A hidden set — a provisional one — reads
  // PROVISIONAL_LABEL in the slot, so the row doesn't look like it's missing
  // data.
  const trailVisible = canSeeHiddenRatings || (match.ratingRevealed ?? true);
  const hasRatingTrail = trailVisible && match.ratingBefore != null && match.ratingAfter != null;
  const track = trackFor(match.mode, match.isPracticing);
  const deltaClass = cn(
    "text-xs tabular-nums",
    track !== "main"
      ? "text-muted-foreground"
      : delta > 0
        ? "text-emerald-600 dark:text-emerald-400"
        : delta < 0
          ? "text-destructive"
          : "text-muted-foreground",
  );
  const ratingTrailTitle =
    track === "practice"
      ? tr(lang, {
          en: "Practice rating before → after",
          es: "Clasificación de práctica antes → después",
        })
      : track === "randitto"
        ? tr(lang, {
            en: "Randitto rating before → after",
            es: "Clasificación de randitto antes → después",
          })
        : tr(lang, { en: "Rating before → after", es: "Clasificación antes → después" });

  return (
    <div className="px-3 py-2 sm:px-4 sm:py-2.5">
      <div
        role="button"
        tabIndex={0}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="cursor-pointer rounded-lg px-1 py-1 outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring sm:px-1.5"
      >
        <div className="flex items-center gap-2.5 sm:gap-3">
          <ResultChip won={match.won} />

          <div className="min-w-0 flex-1">
            {/* Score and opponent share a line — "3–0 vs X" — so the result
                reads before the character detail underneath it. */}
            <p className="flex min-w-0 items-baseline gap-1.5 text-sm">
              {hasScore && (
                <span className="shrink-0 font-semibold tabular-nums">
                  {score.wins}–{score.losses}
                </span>
              )}
              <span className="shrink-0 text-xs text-muted-foreground">vs</span>
              <Link
                href={`/players/${match.opponent.id}`}
                onClick={(e) => e.stopPropagation()}
                className="truncate font-medium text-foreground hover:underline"
              >
                {match.opponent.username}
              </Link>
              {match.isPracticing && (
                <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                  {tr(lang, { en: "Practice", es: "Práctica" })}
                </Badge>
              )}
              {match.mode === MatchMode.RANDITTO && (
                <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                  {tr(lang, { en: "Randitto", es: "Randitto" })}
                </Badge>
              )}
            </p>
            <CharactersLine mine={match.characters} theirs={match.opponentCharacters} lang={lang} />
          </div>

          <div className="flex shrink-0 flex-col items-end gap-0.5">
            {hasRatingTrail ? (
              // Before, after, and the diff on one line — the diff alone
              // doesn't say what ±12 meant at that point in the ladder.
              <span className="flex items-baseline gap-1.5 text-xs tabular-nums" title={ratingTrailTitle}>
                <span className="text-muted-foreground">
                  {formatTrackRating(match.ratingBefore ?? 0, track)} →{" "}
                  {formatTrackRating(match.ratingAfter ?? 0, track)}
                </span>
                <span className={deltaClass}>
                  {delta > 0 ? "+" : ""}
                  {formatRating(delta)}
                </span>
              </span>
            ) : trailVisible ? (
              match.ratingBefore != null && (
                <span className={deltaClass}>
                  {delta > 0 ? "+" : ""}
                  {formatRating(delta)}
                </span>
              )
            ) : (
              <span className="text-xs text-muted-foreground">{tr(lang, PROVISIONAL_LABEL)}</span>
            )}
            {match.confirmedAt && (
              <span className="text-xs tabular-nums text-muted-foreground">
                <LocalTime iso={match.confirmedAt} />
              </span>
            )}
          </div>
        </div>
      </div>

      {hasVod && (
        // Sits under the result row, above any "Wrong result?" disclosure, so
        // the replay affordance reads as an action on this match rather than a
        // marker on the opponent line.
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <Play className="size-3 fill-current" aria-hidden />
          {tr(lang, { en: "Play Replay", es: "Reproducir repetición" })}
        </button>
      )}

      {children}

      {open && (
        <MatchDetailsModal
          match={match}
          viewedPlayerName={viewedPlayerName}
          parentHost={parentHost}
          vodStreams={vodStreams}
          chatLogAction={chatLogAction}
          onClose={close}
          lang={lang}
        />
      )}
    </div>
  );
}

// Read-only match-details modal — same visual language as the confirm dialog
// (portaled backdrop + card panel, Escape to close), but it lists every game
// of the set: characters, stage, and winner, plus the match's chat log (lazy-
// loaded on expand). The panel scrolls as a whole so long chat logs don't
// overflow the viewport. Games that never got a decided winner (disputed or
// admin-reset) are shown as such instead of being silently dropped, so the
// modal reflects the full set that was played. Kept as a plain internal
// function (not exported) so its onClose callback never looks like a
// server-action prop to Next's client-boundary checks.
function MatchDetailsModal({
  match,
  viewedPlayerName,
  parentHost,
  vodStreams,
  chatLogAction,
  onClose,
  lang = "en",
}: {
  match: SerializedMatchHistoryEntryData;
  viewedPlayerName: string;
  parentHost: string;
  vodStreams: readonly (MatchStreamSummary & { vodId: string })[];
  chatLogAction?: ComponentProps<typeof MatchChatLog>["action"];
  onClose: () => void;
  lang?: Lang;
}) {
  // Close on Escape.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  if (typeof document === "undefined") return null;

  const { score } = match;
  const hasScore = score.wins > 0 || score.losses > 0;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      role="dialog"
      aria-modal="true"
      aria-label={`Match vs ${match.opponent.username}`}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />

      {/* Panel */}
      <div className="relative mx-4 max-h-[85vh] w-full max-w-md overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-lg">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-card-foreground">
              {tr(lang, { en: "Match details", es: "Detalles de la partida" })}
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              {match.isPracticing && <Badge variant="outline">{tr(lang, { en: "Practice", es: "Práctica" })}</Badge>}
              {match.mode === MatchMode.RANDITTO && (
                <Badge variant="outline">{tr(lang, { en: "Randitto", es: "Randitto" })}</Badge>
              )}
              <span className="font-medium">
                {viewedPlayerName} <span className="text-muted-foreground">{tr(lang, { en: "vs", es: "contra" })}</span>{" "}
                {match.opponent.username}
              </span>
              {hasScore && (
                <span className="font-semibold tabular-nums">
                  {score.wins}–{score.losses}
                </span>
              )}
            </p>
          </div>
          <ResultChip won={match.won} />
        </div>

        {match.confirmedAt && (
          <p className="mt-0.5 text-xs text-muted-foreground">
            <LocalTime iso={match.confirmedAt} />
          </p>
        )}

        <div className="mt-4 flex flex-col gap-2">
          {match.games.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {tr(lang, {
                en: "No games were recorded for this set.",
                es: "No se registró ningún juego para esta partida.",
              })}
            </p>
          )}
          {match.games.map((game) => (
            <div key={game.gameNumber} className="rounded-lg border border-border bg-muted/30 p-3">
              <p className="text-xs font-medium text-muted-foreground">
                {tr(lang, {
                  en: `Game ${game.gameNumber}`,
                  es: `Juego ${game.gameNumber}`,
                })}
                {game.stage ? `: ${game.stage}` : ""}
              </p>
              <div className="mt-2 flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                  <span className="text-xs font-medium text-foreground">{viewedPlayerName}</span>
                  <span className="flex items-center gap-1.5 text-sm">
                    {game.character && <CharacterIcon name={game.character} size={20} />}
                    {game.character ? characterPickLabel(game.character, game.moveset) : "—"}
                  </span>
                </div>
                {/* Winner's side gets a green W, loser's side a red L; no
                    indicator when the game has no decided winner. */}
                <div className="flex items-center gap-1.5">
                  {game.won !== null ? (
                    <>
                      <Badge variant={game.won ? "success" : "destructive"} className="w-6 justify-center">
                        {game.won ? "W" : "L"}
                      </Badge>
                      <span className="text-xs text-muted-foreground">vs</span>
                      <Badge variant={game.won ? "destructive" : "success"} className="w-6 justify-center">
                        {game.won ? "L" : "W"}
                      </Badge>
                    </>
                  ) : (
                    <span className="text-xs text-muted-foreground">vs</span>
                  )}
                </div>
                <div className="flex min-w-0 flex-1 flex-col items-end gap-0.5">
                  <span className="text-xs font-medium text-foreground">{match.opponent.username}</span>
                  <span className="flex items-center gap-1.5 text-sm">
                    {game.opponentCharacter ? characterPickLabel(game.opponentCharacter, game.opponentMoveset) : "—"}
                    {game.opponentCharacter && <CharacterIcon name={game.opponentCharacter} size={20} />}
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>

        {vodStreams.length > 0 && (
          <div className="mt-4">
            <p className="text-xs font-medium text-muted-foreground">{tr(lang, { en: "Replay", es: "Repetición" })}</p>
            <div className="mt-2 flex flex-col gap-3">
              {vodStreams.map((stream) => {
                // The streamer is one of the two players, so its name is already
                // on hand — no need to store it alongside the capture.
                const streamerName = stream.userId === match.opponent.id ? match.opponent.username : viewedPlayerName;
                const platformName = streamPlatformName(stream.platform);
                const replayUrl = streamVodWatchUrl(stream.platform, stream.vodId, stream.vodOffsetSeconds);
                return (
                  <div key={stream.userId} className="rounded-lg border border-border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <span className="flex items-center gap-1.5 text-xs font-medium">
                        <StreamPlatformIcon
                          platform={stream.platform}
                          className={cn("size-3.5", stream.platform === "twitch" ? "text-[#9146FF]" : "text-red-600")}
                        />
                        {tr(lang, {
                          en: `${streamerName}'s stream`,
                          es: `Stream de ${streamerName}`,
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
                          en: `${streamerName}'s ${platformName} replay`,
                          es: `Repetición de ${streamerName} en ${platformName}`,
                        })}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {chatLogAction && (
          <div className="mt-4">
            <MatchChatLog action={chatLogAction} lang={lang} />
          </div>
        )}

        <div className="mt-4 flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {tr(lang, { en: "Close", es: "Cerrar" })}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
