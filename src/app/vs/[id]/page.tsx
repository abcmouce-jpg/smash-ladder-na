import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Clock, Loader2, Swords } from "lucide-react";
import { auth, signIn, primaryProviderId } from "@/auth";
import { getLang } from "@/lib/i18n";
import { tr, trNode, type Lang } from "@/lib/lang";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CopyButton } from "@/components/copy-button";
import { challengeLink, getChallengeHost, type ChallengeHost } from "@/lib/challenge";
import type { ChallengeRefusal } from "@/lib/lobby";
import { echoGroupLabel, type SmashCharacter } from "@/lib/characters";
import { getCharacterUsage, getHeadToHead } from "@/lib/players";
import { isRatingVisible, PROVISIONAL_GAMES_THRESHOLD } from "@/lib/rank-tier";
import { MatchMode } from "@/generated/prisma/enums";
import { SITE_NAME } from "@/lib/site";
import { ChallengeRefresher } from "@/components/challenge-refresher";
import { getOwnChallengeRequest } from "@/lib/challenge";
import { touchChallengeRequest } from "@/lib/lobby";
import { ChallengeRequestStatus } from "@/generated/prisma/enums";
import { cancelChallengeRequestAction, requestChallengeAction } from "./actions";

// Deliberately timeless, because this is the text Discord caches.
//
// A paste unfurls once and Discord keeps that embed; a link pinned in a
// server is then showing an embed built hours or days before anyone reads it.
// So nothing here states whether the offer is live — that question is
// answered by the page itself, on every load. The embed only says whose link
// it is and what clicking it does, which stays true for as long as the link
// exists.
//
// noindex for the same reason profiles below the leaderboard floor are: one
// of these exists per account, they are nothing but an invitation to a page
// that is usually inert, and the site does not need several thousand more
// near-identical pages in the index (see generateMetadata in
// src/app/players/[id]/page.tsx).
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const [host, lang] = await Promise.all([getChallengeHost(id), getLang()]);
  if (!host) return { robots: { index: false, follow: false } };

  const title = tr(lang, {
    en: `Play ${host.username} — ${SITE_NAME}`,
    es: `Juega contra ${host.username} — ${SITE_NAME}`,
  });
  return {
    title,
    description: tr(lang, {
      en: `${host.username} is offering a set on ${SITE_NAME}. Click while they're in the queue and you'll be matched with them right away.`,
      es: `${host.username} ofrece una partida en ${SITE_NAME}. Haz clic mientras esté en la cola y se te emparejará con él de inmediato.`,
    }),
    robots: { index: false, follow: false },
    openGraph: {
      title,
      // The profile's own rank card, so a pasted challenge unfurls with the
      // player's rating and main on it rather than the site-wide image.
      images: [`/players/${host.id}/opengraph-image`],
    },
  };
}

function modeBadges(host: ChallengeHost, lang: Lang) {
  if (!host.liveEntry) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {host.liveEntry.mode === MatchMode.RANDITTO && (
        <Badge variant="secondary">
          {tr(lang, { en: "Randitto (assigned fighters)", es: "Randitto (personajes asignados)" })}
        </Badge>
      )}
      {host.liveEntry.isPracticing && (
        <Badge variant="secondary">
          {tr(lang, { en: "Practice — unrated for them", es: "Práctica — no cuenta para su rating" })}
        </Badge>
      )}
    </div>
  );
}

// One line per thing that can say no, in the accepter's own terms. They can't
// see the host's settings, so a refusal that doesn't name the rule reads as
// the site being broken.
function refusalText(reason: ChallengeRefusal | "SIGN_IN", host: ChallengeHost, lang: Lang) {
  switch (reason) {
    case "SIGN_IN":
      return tr(lang, { en: "Sign in first, then accept.", es: "Inicia sesión y luego acepta." });
    case "SELF":
      return tr(lang, { en: "This is your own link.", es: "Este es tu propio enlace." });
    case "QUEUE_CLOSED":
      return tr(lang, {
        en: "The ladder is between seasons right now, so no new matches are being created.",
        es: "La escalera está entre temporadas, así que no se crean partidas nuevas.",
      });
    case "NOT_QUEUED":
      return tr(lang, {
        en: `${host.username} left the queue — the link works again the next time they're searching.`,
        es: `${host.username} salió de la cola — el enlace vuelve a funcionar cuando esté buscando otra vez.`,
      });
    case "TAKEN":
      return tr(lang, {
        en: "Someone else got there first.",
        es: "Alguien más llegó antes.",
      });
    case "BANNED":
      return tr(lang, { en: "Your account can't queue.", es: "Tu cuenta no puede entrar en la cola." });
    case "BLOCKED":
      return tr(lang, {
        en: "You and this player can't be matched.",
        es: "No puedes emparejarte con este jugador.",
      });
    case "ALREADY_PLAYING":
      return tr(lang, {
        en: "You're already in a match. Finish and report it first.",
        es: "Ya estás en una partida. Termínala y repórtala primero.",
      });
    case "QUEUE_COOLDOWN":
      return tr(lang, {
        en: "You timed out of your last match, so you're on a short queue cooldown.",
        es: "Se te acabó el tiempo en tu última partida, así que tienes una espera corta.",
      });
    case "MODE_MISMATCH":
      return tr(lang, {
        en: "You're queued in the other mode. Cancel that search, then accept.",
        es: "Estás en la cola del otro modo. Cancela esa búsqueda y luego acepta.",
      });
    case "NO_REGION":
      return tr(lang, {
        en: "Pick your region in Settings first — matchmaking here goes by distance.",
        es: "Elige tu región en Ajustes primero — aquí el emparejamiento va por distancia.",
      });
    case "REQUEST_GONE":
      return tr(lang, {
        en: "That request is no longer open — ask again if you're both still around.",
        es: "Esa solicitud ya no está abierta — pídelo otra vez si ambos siguen por aquí.",
      });
    case "FILTERS":
      return tr(lang, {
        en: "Your settings and theirs don't allow this match — the rating gap, the distance, the wired requirement, or a rematch cooldown from a set you two already played.",
        es: "Tus ajustes y los suyos no permiten esta partida — la diferencia de rating, la distancia, el requisito de cable, o la espera por una partida que ya jugaron.",
      });
  }
}

const REFUSALS: readonly (ChallengeRefusal | "SIGN_IN")[] = [
  "SIGN_IN",
  "SELF",
  "QUEUE_CLOSED",
  "NOT_QUEUED",
  "TAKEN",
  "BANNED",
  "BLOCKED",
  "ALREADY_PLAYING",
  "QUEUE_COOLDOWN",
  "MODE_MISMATCH",
  "NO_REGION",
  "REQUEST_GONE",
  "FILTERS",
] as const;

export default async function ChallengePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ e?: string }>;
}) {
  const [{ id }, { e }, session, lang] = await Promise.all([params, searchParams, auth(), getLang()]);
  const host = await getChallengeHost(id);
  if (!host) notFound();

  const viewerId = session?.user?.id ?? null;
  // Nobody should have to decide whether to accept blind. Whatever the ladder
  // shows about this player anywhere else is on the card: the rating, what
  // they actually play (live usage, not just the stored main — same source
  // the profile reads), how much they have played, and, for a signed-in
  // clicker, the two players' own record against each other. The host sees
  // the same about whoever accepts, from the lobby, the moment the match
  // exists.
  const [characters, headToHead, own] = await Promise.all([
    getCharacterUsage(host.id),
    viewerId && viewerId !== host.id ? getHeadToHead(viewerId, host.id) : Promise.resolve(null),
    viewerId && viewerId !== host.id ? getOwnChallengeRequest(viewerId, host.id) : Promise.resolve(null),
  ]);

  // Renewed from the render, which the refresher below drives on a poll — the
  // same arrangement the lobby page has with touchWaitingLobbyEntry. This is
  // the asker's "still here", and the host cannot accept a request that has
  // stopped being renewed.
  const pending = own?.status === ChallengeRequestStatus.PENDING && own.expiresAt > new Date() ? own : null;
  if (viewerId && pending) await touchChallengeRequest(viewerId, pending.id);

  const isHost = viewerId === host.id;
  const live = !!host.liveEntry;
  const refusal = REFUSALS.find((candidate) => candidate === e) ?? null;
  // Provisional ratings are hidden from everyone, the player themselves
  // included (see isRatingVisible) — so saying so here, with the count,
  // leaves neither side knowing something the other doesn't, which showing
  // the raw number to opponents alone would not.
  const rating = isRatingVisible(host.gamesPlayed, false) ? Math.round(host.rating) : null;
  const top = characters.slice(0, 3);
  const link = challengeLink(host.id);

  return (
    <main className="mx-auto w-full max-w-lg px-4 py-10 sm:px-6 sm:py-12">
      <Card className="overflow-hidden border-primary/30">
        <CardHeader className="border-b border-border bg-primary/5">
          <div className="flex items-center gap-3 sm:gap-4">
            {host.avatarUrl && (
              <Image
                src={host.avatarUrl}
                alt={host.username}
                width={56}
                height={56}
                className="size-12 rounded-full sm:size-14"
              />
            )}
            <div className="min-w-0 flex-1">
              <CardTitle className="truncate text-lg">
                {trNode(lang, {
                  en: <>Play {host.username}</>,
                  es: <>Juega contra {host.username}</>,
                })}
              </CardTitle>
              <CardDescription className="mt-0.5">
                {rating
                  ? tr(lang, {
                      en: `${rating} rating · ${host.gamesPlayed} sets`,
                      es: `${rating} de rating · ${host.gamesPlayed} partidas`,
                    })
                  : tr(lang, {
                      en: `Provisional — ${host.gamesPlayed}/${PROVISIONAL_GAMES_THRESHOLD} sets, rating hidden from everyone until then`,
                      es: `Provisional — ${host.gamesPlayed}/${PROVISIONAL_GAMES_THRESHOLD} partidas; el rating está oculto para todos hasta entonces`,
                    })}
                {host.region ? ` · ${host.region}` : ""}
              </CardDescription>
            </div>
            <Link
              href={`/players/${host.id}`}
              className="shrink-0 text-xs text-muted-foreground underline underline-offset-2"
            >
              {tr(lang, { en: "Profile", es: "Perfil" })}
            </Link>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-4 pt-4">
          {top.length > 0 && (
            <dl className="flex flex-col gap-1 text-sm">
              {top.map((character) => (
                <div key={character.character} className="flex items-baseline justify-between gap-3">
                  <dt className="min-w-0 truncate text-foreground">
                    {echoGroupLabel(character.character as SmashCharacter, lang)}
                  </dt>
                  <dd className="shrink-0 tabular-nums text-muted-foreground">
                    {tr(lang, {
                      en: `${character.usagePercent}% of games · ${character.winRate}% won · ${character.games}`,
                      es: `${character.usagePercent}% de juegos · ${character.winRate}% ganados · ${character.games}`,
                    })}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {headToHead && (
            <p className="text-sm text-muted-foreground">
              {tr(lang, {
                en: `Your record against them: ${headToHead.wins}-${headToHead.losses}.`,
                es: `Tu historial contra él: ${headToHead.wins}-${headToHead.losses}.`,
              })}
            </p>
          )}

          {refusal && (
            <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
              {refusalText(refusal, host, lang)}
            </p>
          )}

          {live ? (
            <div className="flex flex-col gap-3">
              <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                <Loader2 className="size-4 animate-spin text-primary" />
                {tr(lang, { en: "In the queue right now", es: "En la cola ahora mismo" })}
              </p>
              {modeBadges(host, lang)}
              <p className="text-sm text-muted-foreground">
                {tr(lang, {
                  en: "Ask, and the match starts as soon as they accept. It's a rated set unless a badge above says otherwise.",
                  es: "Pide la partida y empieza en cuanto acepten. Cuenta para el rating salvo que una etiqueta de arriba diga lo contrario.",
                })}
              </p>
            </div>
          ) : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="size-4 shrink-0" />
              {tr(lang, {
                en: `${host.username} isn't searching right now. The link goes live again the moment they queue — keep it, it doesn't expire.`,
                es: `${host.username} no está buscando ahora. El enlace vuelve a funcionar en cuanto entre en la cola — guárdalo, no caduca.`,
              })}
            </p>
          )}

          {isHost ? (
            <div className="border-t border-border pt-4">
              <p className="text-xs text-muted-foreground">
                {tr(lang, {
                  en: "This is your own challenge link. Paste it anywhere — it only pairs people with you while you're in the queue.",
                  es: "Este es tu enlace de desafío. Pégalo donde quieras — solo empareja mientras estés en la cola.",
                })}
              </p>
              <div className="mt-2 flex items-center gap-2">
                <code className="max-w-full flex-1 truncate rounded-md border border-border bg-muted px-2 py-1 font-mono text-xs">
                  {link}
                </code>
                <CopyButton text={link} />
              </div>
            </div>
          ) : viewerId && pending ? (
            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                <Loader2 className="size-4 animate-spin text-primary" />
                {tr(lang, {
                  en: `Asked — waiting for ${host.username} to accept.`,
                  es: `Solicitud enviada — esperando que ${host.username} acepte.`,
                })}
              </p>
              <p className="text-sm text-muted-foreground">
                {tr(lang, {
                  en: "They can see the same about you as you can see about them. Keep this page open — the request lapses if you leave.",
                  es: "Ellos ven lo mismo de ti que tú de ellos. Deja esta página abierta — la solicitud caduca si te vas.",
                })}
              </p>
              <form action={cancelChallengeRequestAction}>
                <input type="hidden" name="hostId" value={host.id} />
                <input type="hidden" name="requestId" value={pending.id} />
                <Button type="submit" variant="outline">
                  {tr(lang, { en: "Cancel request", es: "Cancelar solicitud" })}
                </Button>
              </form>
              <ChallengeRefresher />
            </div>
          ) : viewerId && own?.status === ChallengeRequestStatus.ACCEPTED ? (
            <Link href="/lobby" className="border-t border-border pt-4">
              <Button size="lg" className="w-full">
                {tr(lang, { en: "They accepted — go to the match", es: "Aceptó — ve a la partida" })}
              </Button>
            </Link>
          ) : viewerId ? (
            <div className="flex flex-col gap-2">
              {own?.status === ChallengeRequestStatus.DECLINED && (
                <p className="text-sm text-muted-foreground">
                  {tr(lang, {
                    en: `${host.username} passed on that one.`,
                    es: `${host.username} no aceptó esa.`,
                  })}
                </p>
              )}
              <form action={requestChallengeAction}>
                <input type="hidden" name="hostId" value={host.id} />
                <Button type="submit" size="lg" className="w-full" disabled={!live}>
                  <Swords className="size-4" />
                  {live
                    ? tr(lang, { en: "Ask for a match", es: "Pedir una partida" })
                    : tr(lang, { en: "Not searching right now", es: "No está buscando ahora" })}
                </Button>
              </form>
              {live && (
                <p className="text-xs text-muted-foreground">
                  {tr(lang, {
                    en: "They have to accept before the match is created — they see your rating, characters and record against them, the same as you see theirs.",
                    es: "Tienen que aceptar antes de crear la partida — ven tu rating, personajes e historial contra ellos, igual que tú ves los suyos.",
                  })}
                </p>
              )}
            </div>
          ) : (
            <form
              action={async () => {
                "use server";
                // Back to this page rather than the lobby: they came for one
                // specific person's set, and the offer may well still be live
                // when they land.
                await signIn(primaryProviderId, { redirectTo: `/vs/${host.id}` });
              }}
            >
              <Button type="submit" size="lg" className="w-full">
                {tr(lang, { en: "Sign in to accept", es: "Inicia sesión para aceptar" })}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
