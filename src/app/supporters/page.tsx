import type { Metadata } from "next";
import { Coffee, Heart } from "lucide-react";
import { prisma } from "@/lib/db";
import { KOFI_URL } from "@/lib/links";
import { getLang } from "@/lib/i18n";
import { getSupporterCount } from "@/lib/public-stats";
import { GOLD_SUPPORTER_MIN_AMOUNT_USD, KOFI_SUPPORTER_GRACE_DAYS } from "@/lib/supporters";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { tr } from "@/lib/lang";
import { PUBLISHES_SPANISH, HAS_KOFI, SITE_NAME } from "@/lib/site";
import { notFound } from "next/navigation";

export const metadata: Metadata = {
  alternates: PUBLISHES_SPANISH ? { languages: { "es-MX": "/es" } } : undefined,
};

export default async function SupportersPage() {
  if (!HAS_KOFI) notFound();

  const [lang, supporterCount] = await Promise.all([getLang(), getSupporterCount()]);

  // Only donors who left is_public: true on Ko-fi's end are shown here — see
  // the isPublic comment on the KofiDonation model. supporterCount above
  // counts everyone (including opted-out donors), so it can run ahead of
  // how many actually show up in the list below.
  const donations = await prisma.kofiDonation.findMany({
    where: { isPublic: true },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  // Gold donations float to the top regardless of date — a one-off big
  // contribution shouldn't scroll off the page just because it's a few
  // weeks old. Stable sort keeps createdAt desc as the tiebreaker within
  // each tier since the query above already produced that order.
  const sortedDonations = [...donations].sort((a, b) => {
    const aGold = Number(a.amount) >= GOLD_SUPPORTER_MIN_AMOUNT_USD ? 1 : 0;
    const bGold = Number(b.amount) >= GOLD_SUPPORTER_MIN_AMOUNT_USD ? 1 : 0;
    return bGold - aGold;
  });

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-16">
      <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
        <Heart className="size-6 text-primary" />
        {tr(lang, { en: "Supporters", es: "Colaboradores" })}
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {tr(lang, {
          en: "Hosting and domain costs come out of pocket — these are the people who help cover that.",
          es: "Hosting y dominio se pagan de nuestro bolsillo — estas son las personas que ayudan a cubrirlo.",
        })}
      </p>
      {supporterCount > 0 && (
        <p className="mt-1 text-sm font-medium text-foreground">
          {tr(lang, {
            en: `${supporterCount} ${supporterCount === 1 ? "person has" : "people have"} chipped in so far.`,
            es:
              supporterCount === 1
                ? "1 persona ha colaborado hasta ahora."
                : `${supporterCount} personas han colaborado hasta ahora.`,
          })}
        </p>
      )}

      <div className="mt-6 flex max-w-2xl flex-col gap-3 text-sm text-muted-foreground">
        <p>
          {tr(lang, {
            en: `Running ${SITE_NAME} costs money every month whether anyone plays or not: the servers that hold the ladder, the database behind every rating, and the domain. None of that is funded by anything but the person running it, and supporting it is entirely optional — nothing on the ladder is paywalled, and nobody is matched differently for paying.`,
            es: `Mantener ${SITE_NAME} cuesta dinero cada mes, se juegue o no: los servidores que sostienen la clasificación, la base de datos detrás de cada rating, y el dominio. Nada de eso lo paga nadie más que quien lo administra, y apoyarlo es totalmente opcional — nada de la clasificación está detrás de un muro de pago, y nadie recibe emparejamientos distintos por pagar.`,
          })}
        </p>
        <p>
          {tr(lang, {
            en: `What a supporter gets is the site without ads — the ad script is not loaded for you at all, rather than the slots being hidden — and a badge on your profile. A single payment of $${GOLD_SUPPORTER_MIN_AMOUNT_USD} or more also unlocks Gold: your own analytics page, with your rating over time and your win rate broken down by character and by stage, plus a short message that posts for you when a match ends.`,
            es: `Un colaborador obtiene el sitio sin anuncios — el script de anuncios no se carga para ti en absoluto, no es que solo se oculten los espacios — y una insignia en tu perfil. Un pago único de $${GOLD_SUPPORTER_MIN_AMOUNT_USD} o más también desbloquea Gold: tu propia página de análisis, con tu clasificación a lo largo del tiempo y tu porcentaje de victorias desglosado por personaje y por escenario, además de un mensaje corto que se publica por ti cuando termina una partida.`,
          })}
        </p>
        <p>
          {tr(lang, {
            en: `Ko-fi has no way to tell us which account paid, so the link is a code: open Settings, copy your supporter code, and paste it into the donation message. The code is yours permanently and never changes, so one already sitting in an old receipt still works. A monthly membership keeps its perks for ${KOFI_SUPPORTER_GRACE_DAYS} days after each payment — Ko-fi only tells us about successful payments and never about cancellations, so the perks have to lapse on their own rather than when you cancel.`,
            es: `Ko-fi no tiene forma de decirnos qué cuenta pagó, así que el vínculo es un código: abre Ajustes, copia tu código de colaborador y pégalo en el mensaje de la donación. El código es tuyo para siempre y nunca cambia, así que uno que ya esté en un recibo viejo sigue funcionando. Una membresía mensual conserva sus beneficios ${KOFI_SUPPORTER_GRACE_DAYS} días después de cada pago — Ko-fi solo nos informa de los pagos exitosos y nunca de las cancelaciones, así que los beneficios tienen que caducar por su cuenta en lugar de cuando cancelas.`,
          })}
        </p>
        <p>
          {tr(lang, {
            en: "The list further down is only the people who left their donation public on Ko-fi. The count above it includes everyone, so it runs ahead of the list by however many chose not to be named, and a donation is no less counted for being private.",
            es: "La lista de más abajo son solo las personas que dejaron su donación pública en Ko-fi. El conteo de arriba incluye a todos, así que va por delante de la lista según cuántos prefirieron no aparecer, y una donación no cuenta menos por ser privada.",
          })}
        </p>
      </div>

      <a href={KOFI_URL} target="_blank" rel="noreferrer" className="mt-6 block">
        <Card className="transition-colors hover:border-foreground/30">
          <CardHeader>
            <Coffee className="size-5 text-muted-foreground" />
            <CardTitle className="text-base">
              {tr(lang, { en: "Support us on Ko-fi", es: "Apóyanos en Ko-fi" })}
            </CardTitle>
            <CardDescription>
              {tr(lang, {
                en: "Paste your supporter code (in Settings) into the donation message to remove ads and get the supporter badge.",
                es: "Pega tu código de colaborador (en Ajustes) en el mensaje de la donación para quitar los anuncios y obtener la insignia de colaborador.",
              })}
            </CardDescription>
          </CardHeader>
        </Card>
      </a>

      <div className="mt-8">
        {donations.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {tr(lang, {
              en: "No public supporters to show yet.",
              es: "Todavía no hay colaboradores públicos que mostrar.",
            })}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {sortedDonations.map((d) => {
              const isGold = Number(d.amount) >= GOLD_SUPPORTER_MIN_AMOUNT_USD;
              return (
                <li key={d.id}>
                  <Card className={isGold ? "border-amber-500/40 py-0" : "py-0"}>
                    <CardContent className="flex items-start justify-between gap-4 py-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">
                          {isGold && "🏆 "}
                          {d.fromName}
                        </p>
                        {d.message && <p className="mt-0.5 text-sm text-muted-foreground">{d.message}</p>}
                      </div>
                      <span className="shrink-0 text-sm font-medium tabular-nums text-muted-foreground">
                        {d.currency} {Number(d.amount).toFixed(2)}
                      </span>
                    </CardContent>
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="mt-8">
        <Button asChild variant="outline" size="sm">
          <a href={KOFI_URL} target="_blank" rel="noreferrer">
            <Coffee className="size-3.5" />
            {tr(lang, { en: "Go to Ko-fi", es: "Ir a Ko-fi" })}
          </a>
        </Button>
      </div>
    </main>
  );
}
