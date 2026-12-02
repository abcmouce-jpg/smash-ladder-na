"use server";

import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { cancelChallengeRequest, requestChallenge, respondToChallengeRequest } from "@/lib/lobby";

// The asker's half of the handshake. Everything it is allowed to refuse, and
// why it refuses rather than throwing, is in challengeEligibility.
//
// A refusal leaves through a redirect so the reason lands in the URL: a
// reload then shows the same answer instead of silently asking again. A
// success needs no parameter — the page reads the request it just made and
// shows it waiting.
export async function requestChallengeAction(formData: FormData) {
  const hostId = String(formData.get("hostId") ?? "");
  const back = `/vs/${encodeURIComponent(hostId)}`;

  const session = await auth();
  if (!session?.user?.id) redirect(`${back}?e=SIGN_IN`);

  const result = await requestChallenge(hostId, session.user.id);
  if (!result.ok) redirect(`${back}?e=${result.reason}`);
  redirect(back);
}

export async function cancelChallengeRequestAction(formData: FormData) {
  const hostId = String(formData.get("hostId") ?? "");
  const requestId = String(formData.get("requestId") ?? "");
  const session = await auth();
  if (session?.user?.id) await cancelChallengeRequest(session.user.id, requestId);
  redirect(`/vs/${encodeURIComponent(hostId)}`);
}

// The host's half, from the lobby page's own list of asks. Lives here with
// the asker's actions rather than in the lobby's, so the two ends of one
// handshake stay next to each other.
export async function respondToChallengeRequestAction(formData: FormData) {
  const requestId = String(formData.get("requestId") ?? "");
  const accept = formData.get("accept") === "1";
  const session = await auth();
  if (!session?.user?.id) redirect("/lobby");

  await respondToChallengeRequest(session.user.id, requestId, accept);
  // Either way the lobby is where the answer shows: a match if it was yes,
  // the queue again if it was no.
  redirect("/lobby");
}
