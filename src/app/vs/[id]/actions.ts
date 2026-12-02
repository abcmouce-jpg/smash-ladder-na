"use server";

import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { pairViaChallengeLink } from "@/lib/lobby";

// The click that is the accepter's half of the agreement. Everything it is
// allowed to refuse, and why it refuses rather than throwing, is in
// pairViaChallengeLink.
//
// Both outcomes leave through a redirect rather than a rendered result: on a
// match there is somewhere much better to be (the lobby, where the room code
// and the report buttons live, and where both players' pages already poll),
// and on a refusal the reason belongs in the URL so a reload shows the same
// answer instead of silently re-firing the accept.
export async function acceptChallengeAction(formData: FormData) {
  const hostId = String(formData.get("hostId") ?? "");
  const back = `/vs/${encodeURIComponent(hostId)}`;

  const session = await auth();
  if (!session?.user?.id) redirect(`${back}?e=SIGN_IN`);

  const result = await pairViaChallengeLink(hostId, session.user.id);
  if (!result.ok) redirect(`${back}?e=${result.reason}`);
  redirect("/lobby");
}
