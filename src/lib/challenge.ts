import { prisma } from "@/lib/db";
import { LobbyEntryStatus, UserStatus } from "@/generated/prisma/enums";
import { siteOrigin } from "@/lib/site-url";
import { DELETED_USERNAME } from "@/lib/account";

// The URL a player pastes wherever their people already are — their crew's
// Discord server, a DM, a tweet — to offer whoever clicks it a match right
// now. See pairViaChallengeLink in lib/lobby.ts for what a click does and why
// it is still both sides agreeing.
//
// Keyed on the account id rather than the username, matching /players/[id]:
// usernames are self-editable here, and a link pinned in someone's server has
// to keep working after they rename.
export function challengeLink(userId: string) {
  return `${siteOrigin()}/vs/${userId}`;
}

export type ChallengeHost = NonNullable<Awaited<ReturnType<typeof getChallengeHost>>>;

// The host as the clicker gets to see them: who they are, and whether their
// offer is live this second. Public columns only — this page is reachable by
// anyone holding the link, so it carries exactly what the leaderboard and
// their profile already show and nothing else.
export async function getChallengeHost(hostId: string) {
  const [host, entry] = await Promise.all([
    prisma.user.findUnique({
      where: { id: hostId },
      select: {
        id: true,
        username: true,
        avatarUrl: true,
        mainCharacter: true,
        rating: true,
        gamesPlayed: true,
        region: true,
        status: true,
      },
    }),
    prisma.ratingLobbyEntry.findFirst({
      where: { userId: hostId, status: LobbyEntryStatus.WAITING, expiresAt: { gt: new Date() } },
      select: { mode: true, isPracticing: true, joinedAt: true },
    }),
  ]);
  if (!host || host.status === UserStatus.BANNED || host.username === DELETED_USERNAME) return null;
  // Not "is this player online" — it is "is this player, right now, sitting in
  // the queue asking to be matched", which is the whole of their side of the
  // agreement. It goes stale on its own (see LOBBY_ENTRY_TTL_MS).
  return { ...host, liveEntry: entry };
}
