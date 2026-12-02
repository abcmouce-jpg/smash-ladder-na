"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { POLL_INTERVAL_MS } from "@/lib/lobby-poll";

// Keeps the challenge page's own request alive and shows the host's answer
// when it comes. Both happen through the server render rather than through
// calls of their own: the page renews the request each time it renders (the
// same arrangement the lobby page has with touchWaitingLobbyEntry), so one
// refresh does both jobs.
//
// Runs only while there is something to wait for, which the page decides.
// Unlike the lobby's poller this keeps going in a hidden tab: an asker who
// tabbed away is exactly the one whose request would otherwise lapse while
// the host was deciding.
export function ChallengeRefresher() {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [router]);
  return null;
}
