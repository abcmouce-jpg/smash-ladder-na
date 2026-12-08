import type { Metadata } from "next";
import { SITE_NAME, instanceText } from "@/lib/site";
import Link from "next/link";
import { Trophy } from "lucide-react";
import { auth } from "@/auth";
import { listTournaments } from "@/lib/tournaments";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { CreateTournamentForm } from "@/components/create-tournament-form";
import { getLang } from "@/lib/i18n";
import { tr, type Lang } from "@/lib/lang";

const STATUS_VARIANT = {
  SIGNUPS: "outline",
  IN_PROGRESS: "secondary",
  COMPLETED: "success",
  CANCELLED: "destructive",
} as const;

// English reads the enum straight off the row, lowercased; the other
// languages need a table, so they get one each.
const STATUS_LABELS: Record<Lang, Record<string, string> | null> = {
  en: null,
  es: { SIGNUPS: "inscripciones", IN_PROGRESS: "en curso", COMPLETED: "completado", CANCELLED: "cancelado" },
};

export function tournamentStatusLabel(status: string, lang: Lang): string {
  return STATUS_LABELS[lang]?.[status] ?? status.toLowerCase();
}

// Its own title and description rather than the layout's site-wide pair,
// so this page is not one more of several thousand that introduce
// themselves to a crawler with the same two lines. The canonical pins the
// filtered and paginated variants of this URL to the plain one.
export const metadata: Metadata = {
  title: `${instanceText({ en: "Tournaments", es: "Torneos" })} — ${SITE_NAME}`,
  description: instanceText({
    en: "Community-run brackets on the ladder: open signups, events in progress, and the ones already decided.",
    es: "Torneos organizados por la comunidad: inscripciones abiertas, eventos en curso y los ya decididos.",
  }),
  alternates: { canonical: "/tournaments" },
};

export default async function TournamentsPage() {
  const session = await auth();
  const [tournaments, lang] = await Promise.all([listTournaments(), getLang()]);

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-16">
      <div className="flex items-center gap-2">
        <Trophy className="size-5 text-muted-foreground" />
        <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, { en: "Tournaments", es: "Torneos" })}</h1>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        {tr(lang, {
          en: "Casual, unrated community events — double elimination on start.gg by convention.",
          es: "Eventos casuales de la comunidad que no afectan la clasificación — doble eliminación en start.gg por convención.",
        })}
      </p>

      <div className="mt-6 flex max-w-2xl flex-col gap-3 text-sm text-muted-foreground">
        <p>
          {tr(lang, {
            en: `A tournament here is a signup sheet and an announcement, not a bracket. The bracket itself runs on start.gg, hosted by whoever is running the event; this page is where people on ${SITE_NAME} find it and sign up. Nothing played in one of these events touches your ladder rating — they sit alongside the ranked queue rather than feeding it.`,
            es: `Un torneo aquí es una hoja de inscripción y un anuncio, no un bracket. El bracket corre en start.gg, a cargo de quien organiza el evento; esta página es donde la gente de ${SITE_NAME} lo encuentra y se inscribe. Nada de lo que se juegue en estos eventos afecta tu clasificación — van en paralelo a la cola rankeada, no la alimentan.`,
          })}
        </p>
        <p>
          {tr(lang, {
            en: "Anyone signed in can host one: give it a name, add the start.gg link whenever it exists, and write any format or rules notes into the description. Signups stay open until the host starts the event, and you can join or leave freely for as long as they are. Once the host marks it started, everyone signed up gets a Discord DM with the bracket link, and the entry list is final.",
            es: "Cualquier persona con sesión iniciada puede organizar uno: ponle un nombre, agrega el enlace de start.gg cuando exista, y escribe las notas de formato o reglas en la descripción. Las inscripciones siguen abiertas hasta que el anfitrión inicie el evento, y puedes entrar o salir libremente mientras lo estén. Cuando el anfitrión lo marca como iniciado, todos los inscritos reciben un DM de Discord con el enlace del bracket, y la lista de participantes queda cerrada.",
          })}
        </p>
        <p>
          {tr(lang, {
            en: "The badge on each event is its stage: signups while it is taking entrants, in progress once it has started, then completed or cancelled. The host or a moderator moves it along — nothing expires on its own, so an event stays listed after it is over and the result lives on its start.gg page.",
            es: "La insignia de cada evento indica su etapa: inscripciones mientras acepta participantes, en curso cuando ya empezó, y luego completado o cancelado. El anfitrión o un moderador lo va moviendo — nada expira solo, así que un evento sigue en la lista después de terminar y el resultado queda en su página de start.gg.",
          })}
        </p>
      </div>

      {session?.user?.id && (
        <Card className="mt-8">
          <CardContent className="pt-4">
            <CreateTournamentForm lang={lang} />
          </CardContent>
        </Card>
      )}

      <div className="mt-10 flex flex-col gap-3">
        {tournaments.map((t) => (
          <Link key={t.id} href={`/tournaments/${t.id}`}>
            <Card className="transition-colors hover:border-foreground/30">
              <CardContent className="flex items-center justify-between pt-4">
                <div>
                  <p className="text-sm font-medium">{t.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {tr(lang, { en: "Hosted by", es: "Organizado por" })} {t.host.username} · {t._count.entries}{" "}
                    {tr(lang, {
                      en: t._count.entries === 1 ? "entrant" : "entrants",
                      es: t._count.entries === 1 ? "participante" : "participantes",
                    })}
                  </p>
                </div>
                <Badge variant={STATUS_VARIANT[t.status]}>{tournamentStatusLabel(t.status, lang)}</Badge>
              </CardContent>
            </Card>
          </Link>
        ))}
        {tournaments.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {tr(lang, {
              en: "No tournaments yet — host one above.",
              es: "Aún no hay torneos — organiza uno arriba.",
            })}
          </p>
        )}
      </div>
    </main>
  );
}
