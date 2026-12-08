import type { Metadata } from "next";
import { headers } from "next/headers";
import { Geist, Geist_Mono } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import { auth } from "@/auth";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";
import { RegionSetupBanner } from "@/components/region-setup-banner";
import { QueueStatusBanner } from "@/components/queue-status-banner";
import { PreSeasonBanner } from "@/components/pre-season-banner";
import { SeasonEndingBanner } from "@/components/season-ending-banner";
import { DiscordJoinGate } from "@/components/discord-join-gate";
import { AccountRestrictionBanner } from "@/components/account-restriction-banner";
import { ThemeSync } from "@/components/theme-sync";
import { ADSENSE_CLIENT_ID } from "@/components/ad-slot";
import { Toaster } from "@/components/ui/sonner";
import { siteOrigin } from "@/lib/site-url";
import "./globals.css";
import { SITE_NAME, SITE_DESCRIPTION, DEFAULT_LANG, OG_LOCALE } from "@/lib/site";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// metadataBase resolves every relative canonical/og:url on the site, so
// pinning it to the bare vercel.app domain made every page advertise a
// different origin than the one serving it — a duplicate-content signal
// against the real domain.
const SITE_URL = siteOrigin();
const TITLE = SITE_NAME;
const DESCRIPTION = SITE_DESCRIPTION;

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  icons: {
    icon: "/smash_ladder_icon.png",
    apple: "/smash_ladder_icon.png",
  },
  // No og:image at all: the generated card was removed deliberately. A shared
  // link shows its title and description and nothing else.
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: SITE_URL,
    siteName: TITLE,
    type: "website",
    locale: OG_LOCALE,
  },
  twitter: {
    card: "summary",
    title: TITLE,
    description: DESCRIPTION,
  },
  // Search Console's HTML-tag ownership check, read from the environment so
  // claiming the property is one `vercel env add` and a redeploy rather than a
  // code change — and so each instance can hold its own token.
  //
  // Worth claiming: this site had zero pages indexed after three months live
  // while everything that could block a crawler checked out clean (robots
  // allows, the sitemap serves, no firewall rules, an external fetch gets 200
  // with full content). Without the property there is no way to see which of
  // "not crawled", "crawled and not indexed" or something else is actually
  // happening, so the AdSense rejections stay guesswork.
  //
  // Next.js omits the tag entirely when this is undefined, so an unset
  // variable is simply no tag — not an empty one that fails the check.
  verification: { google: process.env.GOOGLE_SITE_VERIFICATION?.trim() || undefined },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // /stream/* pages are captured directly by OBS as a broadcast overlay —
  // none of the normal site chrome (nav, banners, ads, footer) belongs in
  // that frame, and a transparent background lets them composite over
  // whatever's underneath instead of blocking it with a solid box.
  const pathname = (await headers()).get("x-pathname") ?? "";
  const isStreamOverlay = pathname.startsWith("/stream");
  // Supporters (see User.isSupporter) don't just get the ad slots hidden —
  // the adsbygoogle.js script itself is skipped so no ad request/tracking
  // ever fires for them at all.
  const session = await auth();
  // These are sign-in walls or empty shells for a signed-out visitor (and,
  // for Tournaments specifically, functionally empty for everyone — see the
  // #development note on it having had one event ever). AdSense flagged the
  // account for insufficient content, and loading the ad script here — Auto
  // ads doesn't need an explicit <ins> slot to place one — put real ad
  // requests next to a "sign in to see this" page or a near-empty one. None
  // of these carry an AdSlot anyway.
  //
  // /analytics was missing from this list until now, which defeated the
  // point of having it: signed out it renders a title and one "sign in to
  // view your analytics" line (~350 characters of text), and signed in
  // without Gold it renders a title and one upsell line — and it was still
  // loading adsbygoogle.js, so Auto ads was free to place an ad on exactly
  // the kind of page this list exists to keep ads off.
  const AD_SCRIPT_DISABLED_PATHS = [
    "/lobby",
    "/settings",
    "/tournaments",
    "/notes",
    "/friendlies",
    "/analytics",
    "/join-discord",
  ];
  const isAdThinPage = AD_SCRIPT_DISABLED_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  const showAds = !isStreamOverlay && !isAdThinPage && !session?.user?.isSupporter;
  // A session predating the Discord-membership requirement (or someone who's
  // since left the server) gets the exact same block as a brand-new sign-in
  // attempt would via auth.ts's signIn callback — just render it in place of
  // the page instead of redirecting, since they're already signed in and
  // redirect loops aren't worth the trouble. /join-discord itself is exempt
  // so its own "try again" action has somewhere to land.
  const blockedForDiscord =
    !isStreamOverlay && pathname !== "/join-discord" && Boolean(session?.user?.needsDiscordJoin);

  return (
    <html
      lang={DEFAULT_LANG}
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body
        className={`min-h-full flex flex-col text-foreground ${isStreamOverlay ? "bg-transparent" : "bg-background"}`}
      >
        {/* Plain script tags, not next/script — layout.tsx is a Server
            Component, so these only ever exist in the static SSR'd HTML and
            run before hydration. next/script's beforeInteractive strategy
            re-renders this same element as part of a Client Component on
            the client, which trips React 19's "script tag rendered on the
            client" warning without actually changing what ships. This also
            matters for the AdSense script specifically: next/script's
            default afterInteractive strategy only emits a <link rel=preload>
            in the server-rendered HTML and injects the real <script> tag
            client-side — Google's AdSense site-verification crawler doesn't
            run that JS, so it never saw the actual tag it was looking for. */}
        <script
          id="theme-init"
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem('theme')||'auto';if(t==='dark'||(t==='auto'&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`,
          }}
        />
        <ThemeSync />
        {showAds && ADSENSE_CLIENT_ID && (
          <script
            async
            src={`https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT_ID}`}
            crossOrigin="anonymous"
            suppressHydrationWarning
          />
        )}
        {!isStreamOverlay && <SiteHeader />}
        {/* First among the banners: if the account is restricted, that's the
            one thing the player needs to read before anything else on the
            page makes sense. */}
        {!isStreamOverlay && <AccountRestrictionBanner />}
        {!isStreamOverlay && <PreSeasonBanner />}
        {!isStreamOverlay && <SeasonEndingBanner />}
        {!isStreamOverlay && <RegionSetupBanner />}
        {!isStreamOverlay && <QueueStatusBanner />}
        {blockedForDiscord ? <DiscordJoinGate /> : children}
        {!isStreamOverlay && <SiteFooter />}
        {!isStreamOverlay && <Analytics />}
        {!isStreamOverlay && <Toaster />}
      </body>
    </html>
  );
}
