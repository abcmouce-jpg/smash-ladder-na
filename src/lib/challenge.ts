import { prisma } from "@/lib/db";
import { ChallengeRequestStatus, LobbyEntryStatus, UserStatus } from "@/generated/prisma/enums";
import { siteOrigin } from "@/lib/site-url";
import { DELETED_USERNAME } from "@/lib/account";
import { getCharacterUsage, getHeadToHead } from "@/lib/players";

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

// The asks waiting on this host, as the host needs to see them to answer.
//
// Deliberately the same readout the asker got from the challenge page: who
// they are, what they actually play, and the record between the two of them.
// The handshake exists so that neither side picks the other blind, and that
// only holds if the host is shown what the asker was shown.
//
// Capped, and the per-asker queries only run when there is an ask — this is
// read from the lobby page, which re-renders on a ~5s poll, and an
// unconditional aggregate there is how that page became most of a Neon
// data-transfer bill once before (see getCharacterUsage).
export async function getIncomingChallengeRequests(hostId: string) {
  const requests = await prisma.challengeRequest.findMany({
    where: { hostId, status: ChallengeRequestStatus.PENDING, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "asc" },
    take: 5,
    select: {
      id: true,
      createdAt: true,
      requester: {
        select: { id: true, username: true, avatarUrl: true, rating: true, gamesPlayed: true, region: true },
      },
    },
  });
  if (requests.length === 0) return [];
  const detail = await Promise.all(
    requests.map(async (request) => ({
      characters: (await getCharacterUsage(request.requester.id)).slice(0, 3),
      headToHead: await getHeadToHead(hostId, request.requester.id),
    })),
  );
  return requests.map((request, i) => ({ ...request, ...detail[i] }));
}

// The asker's own side of the same handshake, for the challenge page: whether
// they are still waiting on an answer, and what the answer was if it has
// come. Scoped to the last few minutes so a decision from days ago is not
// still being reported as news.
export async function getOwnChallengeRequest(requesterId: string, hostId: string) {
  return prisma.challengeRequest.findFirst({
    where: {
      requesterId,
      hostId,
      createdAt: { gt: new Date(Date.now() - 10 * 60 * 1000) },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, expiresAt: true, matchId: true },
  });
}
