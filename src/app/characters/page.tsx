import Link from "next/link";
import type { Metadata } from "next";
import { BookOpen } from "lucide-react";
import { getLang } from "@/lib/i18n";
import { tr } from "@/lib/lang";
import { characterSlug, echoGroupLabel, type SmashCharacter } from "@/lib/characters";
import { getAllCharacterGuides } from "@/lib/character-guides";
import { HAS_COMMUNITY_GUIDES, SITE_NAME, instanceText } from "@/lib/site";
import { CharacterIcon } from "@/components/character-icon";
import { Card, CardContent } from "@/components/ui/card";
import { notFound } from "next/navigation";

// This page used to be a 307 to /stats?tab=characters, and that redirect was
// the reason the fighter pages existed without being reachable. Measured on
// production 2026-12-09 as AdsBot-Google: the home page server-renders links
// to /about, /faq, /leaderboard, /stats and six profiles, and not one link to
// any /characters/… page. /stats renders the characters table only when the
// URL already carries ?tab=characters — which nothing links to and the
// sitemap does not list — so a crawler following links from the home page
// reached zero of the thirty-four pages that hold the site's actual prose.
// They were in the sitemap and nowhere else.
//
// So the richest content on the site was orphaned, and what a link-following
// crawler saw instead was the templated bulk. That is the exact shape of the
// complaint every AdSense rejection has made. This gives those pages an index
// to be linked from, and the footer links the index from every page.
export const metadata: Metadata = {
  title: `${instanceText({ en: "Fighters", es: "Luchadores" })} — ${SITE_NAME}`,
  description: instanceText({
    en: "Every fighter the community has written up: match-up notes and habits, with this season's usage on each fighter's page.",
    es: "Cada luchador sobre el que la comunidad ha escrito: notas de enfrentamientos y hábitos, con el uso de esta temporada en la página de cada luchador.",
  }),
  alternates: { canonical: "/characters" },
};

export default async function CharactersIndexPage() {
  if (!HAS_COMMUNITY_GUIDES) notFound();

  const [lang, byCharacter] = await Promise.all([getLang(), getAllCharacterGuides(null)]);

  // Only fighters somebody has actually written about. The other forty-nine
  // pages render fine, but they are a name and a usage table — listing them
  // here would rebuild the templated bulk this page exists to get out from
  // under. The sitemap draws the same line (see its characterEntries).
  const written = [...byCharacter.entries()]
    .map(([character, guides]) => ({ character: character as SmashCharacter, count: guides.length }))
    .sort((a, b) => a.character.localeCompare(b.character));

  const totalGuides = written.reduce((sum, row) => sum + row.count, 0);

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-16">
      <div className="flex items-center gap-2">
        <BookOpen className="size-5 text-muted-foreground" />
        <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, { en: "Fighters", es: "Luchadores" })}</h1>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        {tr(lang, {
          en: "What players here have written down about fighting each one.",
          es: "Lo que los jugadores de aquí han escrito sobre enfrentarse a cada uno.",
        })}
      </p>

      <div className="mt-6 flex max-w-2xl flex-col gap-3 text-sm text-muted-foreground">
        <p>
          {tr(lang, {
            en: `Every fighter below has at least one write-up from somebody on ${SITE_NAME} — what the fighter does early, what tends to catch people out, and what the person writing found worked against it. These are players' own notes rather than an editorial guide, so two write-ups on the same fighter can disagree, and both stay up; the vote on each one is the only ranking.`,
            es: `Cada luchador de abajo tiene al menos una guía escrita por alguien de ${SITE_NAME} — qué hace el luchador al principio, qué suele pillar a la gente desprevenida, y qué le funcionó a quien la escribió. Son notas propias de los jugadores, no una guía editorial, así que dos textos sobre el mismo luchador pueden contradecirse y ambos se quedan; el voto de cada uno es la única clasificación.`,
          })}
        </p>
        <p>
          {tr(lang, {
            en: "Each fighter's page also carries this season's numbers for it — how often it is picked, how it has done, and the highest-rated players using it — pulled from the ladder's own sets rather than from anywhere else. Nothing on these pages needs an account to read.",
            es: "La página de cada luchador también lleva los números de esta temporada — con qué frecuencia se elige, cómo le ha ido, y los jugadores mejor clasificados que lo usan — sacados de las propias partidas de la clasificación y no de otra parte. Nada de estas páginas requiere una cuenta para leerse.",
          })}
        </p>
        <p>
          {tr(lang, {
            en:
              `Writing one needs an account: open Notes, pick the fighter, and post. ` +
              `Fighters nobody has written about yet are not listed here, which is why this is ${written.length} fighters and not the whole roster.`,
            es:
              `Escribir una requiere una cuenta: abre Notas, elige el luchador y publica. ` +
              `Los luchadores sobre los que nadie ha escrito todavía no aparecen aquí, por eso son ${written.length} luchadores y no la plantilla completa.`,
          })}
        </p>
      </div>

      {written.length > 0 && (
        <p className="mt-6 text-sm font-medium text-foreground">
          {tr(lang, {
            en: `${written.length} fighters · ${totalGuides} write-ups`,
            es: `${written.length} luchadores · ${totalGuides} guías`,
          })}
        </p>
      )}

      <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
        {written.map(({ character, count }) => (
          <Link key={character} href={`/characters/${characterSlug(character)}`} prefetch={false}>
            <Card className="py-0 transition-colors hover:border-foreground/30">
              <CardContent className="flex items-center gap-3 py-3">
                <CharacterIcon name={character} size={28} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{echoGroupLabel(character, lang)}</p>
                  <p className="text-xs text-muted-foreground">
                    {tr(lang, {
                      en: `${count} ${count === 1 ? "write-up" : "write-ups"}`,
                      es: `${count} ${count === 1 ? "guía" : "guías"}`,
                    })}
                  </p>
                </div>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>

      {written.length === 0 && (
        <p className="mt-6 text-sm text-muted-foreground">
          {tr(lang, {
            en: "Nobody has written one up yet.",
            es: "Todavía nadie ha escrito ninguna.",
          })}
        </p>
      )}

      <div className="mt-10 flex flex-wrap gap-x-4 gap-y-2 text-sm">
        <Link href="/notes" prefetch={false} className="text-muted-foreground hover:text-foreground hover:underline">
          {tr(lang, { en: "Write one on Notes", es: "Escribe una en Notas" })}
        </Link>
        <Link
          href="/stats?tab=characters"
          prefetch={false}
          className="text-muted-foreground hover:text-foreground hover:underline"
        >
          {tr(lang, { en: "Usage table for the whole roster", es: "Tabla de uso de toda la plantilla" })}
        </Link>
      </div>
    </main>
  );
}
