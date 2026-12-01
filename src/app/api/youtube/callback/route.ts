import { NextResponse, type NextRequest } from "next/server";
import { errorMessage } from "@/lib/localized-error";
import { getLang } from "@/lib/i18n";
import { tr } from "@/lib/lang";
import { auth } from "@/auth";
import {
  connectYouTubeAccount,
  YOUTUBE_CONNECT_DISABLED_MESSAGE,
  YOUTUBE_CONNECT_ENABLED,
  YOUTUBE_STATE_COOKIE,
} from "@/lib/youtube-oauth";

function redirectWithError(request: Request, message: string) {
  const url = new URL("/settings", request.url);
  url.searchParams.set("youtubeError", message);
  return NextResponse.redirect(url);
}

export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.redirect(new URL("/settings", request.url));
  }

  // Connections may have been closed in code while this flow was in flight.
  // Refuse to finish it rather than create a connection the flag is meant to
  // stop.
  if (!YOUTUBE_CONNECT_ENABLED) {
    return redirectWithError(request, tr(await getLang(), YOUTUBE_CONNECT_DISABLED_MESSAGE));
  }

  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  const cookieState = request.cookies.get(YOUTUBE_STATE_COOKIE)?.value;

  if (!code || !state || !cookieState || state !== cookieState) {
    return redirectWithError(
      request,
      tr(await getLang(), {
        en: "That connection request expired or was invalid — try again.",
        es: "Esa solicitud de conexión expiró o no era válida — inténtalo de nuevo.",
      }),
    );
  }

  const redirectUri = new URL("/api/youtube/callback", request.url).toString();

  try {
    await connectYouTubeAccount(session.user.id, code, redirectUri);
  } catch (err) {
    return redirectWithError(request, errorMessage(err, await getLang()));
  }

  const response = NextResponse.redirect(new URL("/settings?youtubeConnected=1", request.url));
  response.cookies.delete(YOUTUBE_STATE_COOKIE);
  return response;
}
