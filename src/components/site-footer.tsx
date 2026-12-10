import Link from "next/link";
import { Coffee } from "lucide-react";
import { X_ACCOUNT_URL, DISCORD_SERVER_URL } from "@/lib/links";
import { getLang } from "@/lib/i18n";
import { getSupporterCount } from "@/lib/public-stats";
import { HAS_KOFI, HAS_DISCORD_SERVER, HAS_COMMUNITY_GUIDES, SITE_NAME } from "@/lib/site";
import { tr } from "@/lib/lang";

export async function SiteFooter() {
  const [lang, supporterCount] = await Promise.all([getLang(), getSupporterCount()]);

  return (
    <footer className="mt-auto border-t border-border">
      <div className="mx-auto flex max-w-3xl flex-col gap-3 px-6 py-6 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:py-4">
        <p>
          {tr(lang, {
            en: `${SITE_NAME} — an independent, fan-run community project. Not affiliated with Nintendo.`,
            es: `${SITE_NAME} — un proyecto comunitario independiente, hecho por fans. No afiliado a Nintendo.`,
          })}
        </p>
        <nav className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Link href="/about" prefetch={false} className="hover:text-foreground hover:underline">
            {tr(lang, { en: "About", es: "Acerca de" })}
          </Link>
          {/* The only link on the site to the fighter write-ups. Before this
              the index was a redirect and nothing pointed at the pages, so
              thirty-four pages of prose were reachable from the sitemap and
              from nowhere else — see the comment on /characters itself. */}
          {HAS_COMMUNITY_GUIDES && (
            <Link href="/characters" prefetch={false} className="hover:text-foreground hover:underline">
              {tr(lang, { en: "Fighters", es: "Luchadores" })}
            </Link>
          )}
          <Link href="/reports" prefetch={false} className="hover:text-foreground hover:underline">
            {tr(lang, { en: "Weekly reports", es: "Informes semanales" })}
          </Link>
          <Link href="/rules" prefetch={false} className="hover:text-foreground hover:underline">
            {tr(lang, { en: "Rules", es: "Reglas" })}
          </Link>
          <Link href="/faq" prefetch={false} className="hover:text-foreground hover:underline">
            Q&amp;A
          </Link>
          <Link href="/privacy" prefetch={false} className="hover:text-foreground hover:underline">
            {tr(lang, { en: "Privacy", es: "Privacidad" })}
          </Link>
          <Link href="/terms" prefetch={false} className="hover:text-foreground hover:underline">
            {tr(lang, { en: "Terms", es: "Términos" })}
          </Link>
          <a
            href={HAS_DISCORD_SERVER ? DISCORD_SERVER_URL : X_ACCOUNT_URL}
            target="_blank"
            rel="noreferrer"
            className="hover:text-foreground hover:underline"
          >
            {HAS_DISCORD_SERVER ? "Discord" : "X"}
          </a>
          {HAS_KOFI && (
            <Link
              href="/supporters"
              prefetch={false}
              className="flex items-center gap-1 hover:text-foreground hover:underline"
            >
              <Coffee className="size-3.5" />
              {tr(lang, { en: "Support us", es: "Apóyanos" })}
              {supporterCount > 0 && ` · ${supporterCount}`}
            </Link>
          )}
        </nav>
      </div>
    </footer>
  );
}
