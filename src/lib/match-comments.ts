import { prisma } from "@/lib/db";
import { asLang } from "@/lib/lang";
import { DEFAULT_LANG } from "@/lib/site";
import type { UserRole } from "@/generated/prisma/enums";
import { translateText } from "@/lib/translate";
import type { Lang } from "@/lib/i18n";
import { LocalizedError } from "@/lib/localized-error";
import { extendGameOnePickWindowForSetup } from "@/lib/match-games";

export async function listMatchComments(userId: string, matchId: string) {
  const match = await prisma.ratingMatch.findUnique({
    where: { id: matchId },
    select: { player1Id: true, player2Id: true },
  });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }

  const [comments, viewer] = await Promise.all([
    // Newest-first with a cap, reversed below: the whole thread was being
    // re-read and re-sent on every 5-second poll of an open match, so a long
    // one cost its full length again every five seconds. The cap is well
    // clear of real threads — 7.6 messages on average, 80 at the 99.9th
    // percentile, 354 at the worst — so in practice this truncates nothing
    // while bounding what a runaway thread can cost.
    prisma.matchComment
      .findMany({
        where: { matchId },
        orderBy: { createdAt: "desc" },
        take: 150,
        include: {
          author: { select: { id: true, username: true, avatarUrl: true, role: true } },
          translations: true,
        },
      })
      .then((rows) => rows.reverse()),
    prisma.user.findUnique({ where: { id: userId }, select: { preferredLanguage: true } }),
  ]);

  // preferredLanguage is nullable — null means "never explicitly set", so it
  // falls back to whatever this instance publishes, the way getLang() does.
  // The old `=== "es" ? "es" : "en"` form filed every Japanese viewer under
  // English, which is what picked the translation they were shown.
  const viewerLang: Lang = asLang(viewer?.preferredLanguage) ?? DEFAULT_LANG;

  return Promise.all(comments.map((c) => attachTranslation(c, userId, viewerLang)));
}

type CommentWithAuthor = Awaited<ReturnType<typeof prisma.matchComment.findMany>>[number] & {
  author: { id: string; username: string; avatarUrl: string | null; role: UserRole };
  translations: { lang: string; body: string }[];
};

async function attachTranslation(comment: CommentWithAuthor, viewerId: string, viewerLang: Lang) {
  // Skip your own messages — you know what you wrote.
  if (comment.authorId === viewerId) return { ...comment, translatedBody: null as string | null };

  // Deliberately not gated on the author's own preferredLanguage setting —
  // that's just their site UI preference, not what language they actually
  // typed this message in (two Spanish-speaking players can easily both
  // have their site language left on the English default while chatting in
  // Spanish). translateText's prompt already returns the text unchanged
  // when it's already in viewerLang, and the UI only shows a "translated"
  // indicator when the result actually differs from the original — so
  // always attempting translation here is what makes both directions work,
  // at the cost of one extra no-op API call for same-language pairs.
  const cached = comment.translations.find((t) => t.lang === viewerLang);
  if (cached) return { ...comment, translatedBody: cached.body };

  try {
    const translated = await translateText(comment.body, viewerLang);
    // Best-effort cache write — a duplicate from a concurrent request just
    // hits the unique constraint, which is fine to ignore.
    await prisma.matchCommentTranslation
      .create({ data: { commentId: comment.id, lang: viewerLang, body: translated } })
      .catch(() => {});
    return { ...comment, translatedBody: translated };
  } catch {
    // Translation failures fall back to showing the original text.
    return { ...comment, translatedBody: null as string | null };
  }
}

export async function postMatchComment(userId: string, matchId: string, body: string) {
  const trimmed = body.trim().slice(0, 500);
  if (!trimmed)
    throw new LocalizedError({
      en: "Comment can't be empty",
      es: "El comentario no puede estar vacío",
    });

  const match = await prisma.ratingMatch.findUnique({
    where: { id: matchId },
    select: { player1Id: true, player2Id: true },
  });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  if (match.player1Id !== userId && match.player2Id !== userId) {
    throw new LocalizedError({
      en: "Not a participant in this match",
      es: "No participas en esta partida",
    });
  }

  await prisma.matchComment.create({ data: { matchId, authorId: userId, body: trimmed } });
  // Most pairs that don't use the room-code field paste the arena ID in here
  // instead, and either way a participant talking is proof the match is still
  // being set up rather than abandoned — so it re-opens game 1's blind-pick
  // window (see extendGameOnePickWindowForSetup). Participants only: a mod
  // dropping into the thread via postMatchCommentAsMod says nothing about
  // whether the players are at their consoles.
  await extendGameOnePickWindowForSetup(matchId);
}

const TYPING_TIMEOUT_MS = 4_000;

export async function isOpponentTyping(matchId: string, userId: string) {
  // Find the other participant in the match
  const match = await prisma.ratingMatch.findUnique({
    where: { id: matchId },
    select: { player1Id: true, player2Id: true },
  });
  if (!match) return false;

  const opponentId = match.player1Id === userId ? match.player2Id : match.player1Id;

  const status = await prisma.matchTypingStatus.findUnique({
    where: { matchId_userId: { matchId, userId: opponentId } },
  });

  if (!status) return false;
  return Date.now() - status.lastTypingAt.getTime() < TYPING_TIMEOUT_MS;
}

// Mod-only spectator path — unlike listMatchComments/postMatchComment, this
// doesn't require the caller to be a participant. Callers (server actions/
// pages) are responsible for the MOD/ADMIN role check.
export async function listMatchCommentsAsMod(matchId: string) {
  return prisma.matchComment.findMany({
    where: { matchId },
    orderBy: { createdAt: "asc" },
    include: { author: { select: { id: true, username: true, avatarUrl: true, role: true } } },
  });
}

export async function postMatchCommentAsMod(modUserId: string, matchId: string, body: string) {
  const trimmed = body.trim().slice(0, 500);
  if (!trimmed)
    throw new LocalizedError({
      en: "Comment can't be empty",
      es: "El comentario no puede estar vacío",
    });
  const match = await prisma.ratingMatch.findUnique({ where: { id: matchId }, select: { id: true } });
  if (!match) throw new LocalizedError({ en: "Match not found", es: "Partida no encontrada" });
  await prisma.matchComment.create({
    data: { matchId, authorId: modUserId, body: `[Mod] ${trimmed}` },
  });
}
