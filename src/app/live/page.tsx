import type { Metadata } from "next";
import { SITE_NAME, instanceText } from "@/lib/site";
import { headers } from "next/headers";
import { Activity, Radio, Swords } from "lucide-react";
import { auth } from "@/auth";
import { getMatchFeed, getMatchFeedStats } from "@/lib/match-feed";
import { attachMatchStreams } from "@/lib/match-streams";
import { serializeSetEntry } from "@/lib/set-entry";
import { PageHeading } from "@/components/page-heading";
import { SetsFeedPoller } from "@/components/sets-feed-poller";
import { LiveStreamProvider } from "@/components/live-streams/selection";
import { LiveStreamStage } from "@/components/live-streams/stage";
import { getLang } from "@/lib/i18n";
import { SetRow } from "@/components/live-streams/set-row";
import { AdSlot } from "@/components/ad-slot";
import { tr, trNode } from "@/lib/lang";

// Its own title and description rather than the layout's site-wide pair,
// so this page is not one more of several thousand that introduce
// themselves to a crawler with the same two lines. The canonical pins the
// filtered and paginated variants of this URL to the plain one.
export const metadata: Metadata = {
  title: `${instanceText({ en: "Live sets", es: "Partidas en directo" })} — ${SITE_NAME}`,
  description: instanceText({
    en: "Sets being played right now, the streams carrying them, and the results as they are confirmed.",
    es: "Las partidas que se están jugando ahora, los directos que las retransmiten y los resultados según se confirman.",
  }),
  alternates: { canonical: "/live" },
};

export default async function SetsFeedPage() {
  const [entries, { inProgress, matchesToday }, lang, session] = await Promise.all([
    getMatchFeed(),
    getMatchFeedStats(),
    getLang(),
    auth(),
  ]);
  // Provisional players' ratings stay hidden on the public feed unless the
  // viewer is a moderator (see isRatingVisible).
  const viewerIsModerator = session?.user?.role === "MOD" || session?.user?.role === "ADMIN";
  const parentHost = (await headers()).get("host") ?? "smash-ladder-na.vercel.app";

  // Finished sets that were streamed can offer a VOD replay in their expanded
  // row. Resolved here rather than in getMatchFeed so the home page's live
  // section doesn't pay for the Helix lookups.
  await attachMatchStreams(entries);

  // Dates can't cross the server→client boundary, so entries are serialized
  // once and reused for both the pinned live section and the SetRow list.
  const serializedEntries = entries.map(serializeSetEntry);
  const liveEntries = serializedEntries.filter((e) => e.hasLiveStreamer);

  // The pinned player resolves to the first live set's preferred side until a
  // pick is made (see resolveLiveStream); seeding the provider with that same
  // pick lets the row for the open stream mark its button selected from load.
  const firstLive = liveEntries[0];
  const firstLivePlayer = firstLive ? (firstLive.player1Live ? firstLive.player1 : firstLive.player2) : null;
  const firstLiveStream = firstLivePlayer?.liveStreams?.[0];
  const initialSelection =
    firstLive && firstLivePlayer && firstLiveStream
      ? { matchId: firstLive.id, playerId: firstLivePlayer.id, platform: firstLiveStream.platform }
      : null;

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6 sm:py-12">
      <SetsFeedPoller />
      <PageHeading
        icon={Radio}
        title={tr(lang, { en: "Live", es: "En vivo" })}
        description={tr(lang, {
          en: "Current and recently-finished sets across the ladder. Sets with a live stream are pinned to the top.",
          es: "Partidas en curso y recién terminadas en todo el ladder. Las partidas con un stream en vivo se fijan arriba.",
        })}
      />

      <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-muted-foreground">
        <span className="flex items-center gap-1.5 tabular-nums">
          <Swords className="size-3.5 text-primary" />
          <span className="font-medium text-foreground">{inProgress}</span>{" "}
          {tr(lang, { en: "in progress", es: "en curso" })}
        </span>
        <span className="flex items-center gap-1.5 tabular-nums">
          <Activity className="size-3.5 text-primary" />
          <span>
            {trNode(lang, {
              en: (
                <>
                  <span className="font-medium text-foreground">{matchesToday}</span> matches today
                </>
              ),
              es: (
                <>
                  <span className="font-medium text-foreground">{matchesToday}</span> partidas hoy
                </>
              ),
            })}
          </span>
        </span>
      </div>

      <LiveStreamProvider initialSelection={initialSelection}>
        {liveEntries.length > 0 && (
          <>
            <section className="mt-8 flex flex-col gap-3">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold tracking-wide">
                <Radio aria-hidden className="size-4 text-red-500" />
                {tr(lang, { en: "Live now", es: "En vivo ahora" })}
              </h2>
              <LiveStreamStage
                entries={liveEntries}
                parentHost={parentHost}
                lang={lang}
                viewerIsModerator={viewerIsModerator}
                setCard
              />
            </section>
            {/* Separates the pinned stream + its card from the feed list below,
                which repeats the same set. */}
            <hr className="mt-6 border-t border-border" />
          </>
        )}

        <div className="mt-6 flex flex-col gap-2">
          {serializedEntries.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {tr(lang, {
                en: "No sets in progress or recently finished.",
                es: "No hay partidas en curso ni recién terminadas.",
              })}
            </p>
          )}
          {serializedEntries.map((entry) => (
            <SetRow
              key={entry.id}
              entry={entry}
              lang={lang}
              viewerIsModerator={viewerIsModerator}
              parentHost={parentHost}
            />
          ))}
        </div>
      </LiveStreamProvider>

      <AdSlot slot={process.env.NEXT_PUBLIC_ADSENSE_SLOT_LIVE} />
    </main>
  );
}
