import { NextResponse } from "next/server";
import { hasBearerSecret } from "@/lib/secret-compare";
import { finalizeExpiredFreeBattlePosts, finalizeExpiredLobbyEntries, finalizeExpiredMatches } from "@/lib/finalize";
import { sweepLobbyPairing } from "@/lib/lobby";
import { autoSuspendWatchlistViolators } from "@/lib/admin-watchlist";
import { endActiveSeasonIfDue, isRolloverHeld } from "@/lib/seasons";

function isAuthorized(request: Request) {
  return hasBearerSecret(request, process.env.CRON_SECRET);
}

async function handle(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Runs first: a season with a scheduledEndAt (see the admin Seasons page)
  // rolls over the moment it passes, cancelling any still-open match as part of
  // the same transaction before anything below gets a chance to touch it. A
  // season with no scheduledEndAt is untouched — still fully manual. The
  // off-season hold is now keyed on the announced restart instant rather than
  // on the queue being closed: gating it on the queue is what left Season 1's
  // rollover unfired for five days once the queue was shut for the off-season,
  // because reopening the queue took a redeploy nobody had a deadline for.
  //
  // vercel.json ticks this every 5 minutes, so a rollover lands within five
  // minutes of a season's announced end rather than whenever the next daily
  // tick happened to come round.
  const seasonRolledOver = isRolloverHeld() ? false : await endActiveSeasonIfDue();

  // Pair off anyone still waiting before considering expiry, so a burst of
  // joins that missed each other at request time gets a second chance.
  const sweepPaired = await sweepLobbyPairing();
  const expiredLobbyEntries = await finalizeExpiredLobbyEntries();
  const { expiredNoReport, autoConfirmed, closedOutOnLead } = await finalizeExpiredMatches();
  const expiredFreeBattlePosts = await finalizeExpiredFreeBattlePosts();
  // Re-checks the same cancel-abuse thresholds cancelMatch enforces live,
  // catching anyone whose auto-suspend already lapsed and who's sat ACTIVE
  // since — see autoSuspendWatchlistViolators' comment.
  const patrolSuspended = await autoSuspendWatchlistViolators();

  return NextResponse.json({
    seasonRolledOver,
    sweepPaired,
    expiredLobbyEntries,
    expiredNoReport,
    autoConfirmed,
    closedOutOnLead,
    expiredFreeBattlePosts,
    patrolSuspended,
  });
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
