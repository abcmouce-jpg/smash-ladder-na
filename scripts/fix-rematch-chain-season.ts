// One-off data repair for the rematch-chain pricing change (see
// nextRatingStates in src/lib/matches.ts and src/lib/rematch-chain.ts).
//
// The OLD model priced every chained set from the FIRST match's rating/RD
// (a frozen baseline) times 0.75^(n-1). The new model prices each set from the
// LIVE state, so a chain now decays through both the schedule and RD shrinkage.
// Every season set rated under the old model — and every later set that built
// on it — therefore carries the wrong number.
//
// This replays the whole season's CONFIRMED sets in chronological order through
// the SAME nextRatingStates the live confirm path uses, and rewrites the
// affected match snapshots, the players' current track ratings and the
// main-track RatingHistory. A full chronological replay (rather than patching
// one chain) is required because later sets of every affected player were
// computed from the inflated result.
//
// gamesPlayed is never touched — the same sets were played, just worth
// different amounts. Glicko-2 seasons are seeded from each side's pre-set
// rd/volatility snapshot; Elo/Smashmate seasons only need ratings (their
// rd/volatility are carried unchanged, so they're left alone).
//
// NOT a Prisma migration: Glicko-2's volatility root-find cannot be expressed
// in SQL, and running a rating rewrite automatically at deploy time is unsafe.
// Run it by hand, dry-run first, and read the diff before applying:
//
//   npx tsx scripts/fix-rematch-chain-season.ts                  # dry run (default)
//   npx tsx scripts/fix-rematch-chain-season.ts --season <id>    # target a season
//   npx tsx scripts/fix-rematch-chain-season.ts --apply          # write the fix
//
// After applying, reconcile tier roles separately (scripts/reconcile-tier-roles.ts),
// since the ratings that feed Discord roles moved.
import { prisma } from "../src/lib/db";
import { nextRatingStates, type RatingState } from "../src/lib/matches";
import { applyGlicko2Inactivity, glicko2InactivityPeriods } from "../src/lib/glicko2";
import { REMATCH_CHAIN_WINDOW_MS } from "../src/lib/rematch-chain";
import { readTrack, trackFor, type RatingTrack } from "../src/lib/rating-track";
import { MatchStatus, RatingAlgorithm } from "../src/generated/prisma/enums";

const EPSILON = 1e-9;

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const seasonArgIndex = args.indexOf("--season");
const seasonArg = seasonArgIndex >= 0 ? args[seasonArgIndex + 1] : undefined;

const n2 = (x: number) => x.toFixed(2);
const signed = (x: number) => `${x >= 0 ? "+" : ""}${n2(x)}`;

async function main() {
  const season = seasonArg
    ? await prisma.season.findUniqueOrThrow({ where: { id: seasonArg } })
    : await prisma.season.findFirst({ where: { endsAt: null }, orderBy: { startsAt: "desc" } });
  if (!season) throw new Error("no active season; pass --season <id>");

  const algorithm = season.algorithm;
  const isGlicko = algorithm === RatingAlgorithm.GLICKO2;

  const matches = await prisma.ratingMatch.findMany({
    where: { seasonId: season.id, status: MatchStatus.CONFIRMED, confirmedAt: { not: null } },
    orderBy: [{ confirmedAt: "asc" }, { id: "asc" }],
  });

  console.log(`Season: ${season.name} (${season.id})  algorithm ${algorithm}`);
  console.log(`Confirmed sets: ${matches.length}\n`);
  if (matches.length === 0) return;

  const userIds = [...new Set(matches.flatMap((m) => [m.player1Id, m.player2Id]))];
  const users = await prisma.user.findMany({ where: { id: { in: userIds } } });
  const byId = new Map(users.map((u) => [u.id, u]));
  const name = (id: string) => byId.get(id)?.username ?? id;

  // Pair -> its sets, for chain membership (orientation-independent).
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const byPair = new Map<string, typeof matches>();
  for (const m of matches) {
    const k = pairKey(m.player1Id, m.player2Id);
    const list = byPair.get(k);
    if (list) list.push(m);
    else byPair.set(k, [m]);
  }

  const stateKey = (userId: string, track: RatingTrack) => `${userId}::${track}`;
  const states = new Map<string, RatingState>();
  const lastAt = new Map<string, Date>();

  // gamesPlayed before the first in-season set on a track. Main/practice reset
  // to 0 at a rollover; randitto carries across seasons. In all cases the
  // current value minus the number of in-season confirmed sets is that base.
  const inSeasonGames = new Map<string, number>();
  for (const m of matches) {
    const bump = (userId: string, track: RatingTrack) => {
      const k = stateKey(userId, track);
      inSeasonGames.set(k, (inSeasonGames.get(k) ?? 0) + 1);
    };
    bump(m.player1Id, trackFor(m.mode, m.player1IsPracticing));
    bump(m.player2Id, trackFor(m.mode, m.player2IsPracticing));
  }
  const games = new Map<string, number>();
  for (const [k, count] of inSeasonGames) {
    const sep = k.lastIndexOf("::");
    const userId = k.slice(0, sep);
    const track = k.slice(sep + 2) as RatingTrack;
    const u = byId.get(userId);
    games.set(k, Math.max(0, (u ? readTrack(u, track).gamesPlayed : count) - count));
  }

  function seedSide(
    match: (typeof matches)[number],
    side: 1 | 2,
  ): RatingState {
    const rating = side === 1 ? match.player1RatingBefore : match.player2RatingBefore;
    const rd = side === 1 ? match.player1RdBefore : match.player2RdBefore;
    const volatility = side === 1 ? match.player1VolatilityBefore : match.player2VolatilityBefore;
    if (rating == null) {
      throw new Error(`match ${match.id} has no pre-set rating for player${side}; cannot replay faithfully`);
    }
    if (isGlicko && (rd == null || volatility == null)) {
      throw new Error(`match ${match.id} has no Glicko-2 pre-set rd/volatility for player${side}; cannot replay`);
    }
    return { rating, rd: rd ?? 0, volatility: volatility ?? 0 };
  }

  // Live state going into a set: seed from the stored pre-set snapshot the first
  // time a player is seen on a track this season (it already carries the
  // confirm-time inactivity ageing), then — for Glicko-2 — age the running state
  // by the wall-clock gap to this set, mirroring ageForGlicko2Inactivity.
  function stateBefore(userId: string, track: RatingTrack, at: Date, seed: () => RatingState): RatingState {
    const k = stateKey(userId, track);
    const existing = states.get(k);
    if (!existing) return seed();
    if (!isGlicko) return existing;
    const prev = lastAt.get(k);
    if (!prev) return existing;
    const periods = glicko2InactivityPeriods(at.getTime() - prev.getTime());
    return periods > 0 ? applyGlicko2Inactivity(existing, periods) : existing;
  }

  type Row = {
    matchId: string;
    p1Id: string;
    p2Id: string;
    p1Track: RatingTrack;
    p2Track: RatingTrack;
    p1Before: RatingState;
    p1After: RatingState;
    p2Before: RatingState;
    p2After: RatingState;
    oldP1After: number | null;
    oldP2After: number | null;
    priorLength: number;
    changed: boolean;
  };
  const rows: Row[] = [];

  for (const match of matches) {
    const confirmedAt = match.confirmedAt!;
    const p1Track = trackFor(match.mode, match.player1IsPracticing);
    const p2Track = trackFor(match.mode, match.player2IsPracticing);
    const winner = match.reportedWinnerId;
    if (winner !== match.player1Id && winner !== match.player2Id) {
      throw new Error(`match ${match.id} has a winner that is not a participant`);
    }
    const p1Won = winner === match.player1Id;
    const k1 = stateKey(match.player1Id, p1Track);
    const k2 = stateKey(match.player2Id, p2Track);

    // Chain membership, matching loadRematchChain: prior same-pair, same-mode
    // sets within the 24h window, any pairing method.
    const cutoff = confirmedAt.getTime() - REMATCH_CHAIN_WINDOW_MS;
    const prior = (byPair.get(pairKey(match.player1Id, match.player2Id)) ?? []).filter((m) => {
      if (m.id === match.id || m.mode !== match.mode || m.reportedWinnerId == null) return false;
      const t = m.confirmedAt!.getTime();
      if (t <= cutoff) return false;
      return t < confirmedAt.getTime() || (t === confirmedAt.getTime() && m.id < match.id);
    });
    const chain =
      prior.length === 0
        ? null
        : { prior: prior.map((m) => ({ p1Won: m.reportedWinnerId === match.player1Id })) };

    const p1Before = stateBefore(match.player1Id, p1Track, confirmedAt, () => seedSide(match, 1));
    const p2Before = stateBefore(match.player2Id, p2Track, confirmedAt, () => seedSide(match, 2));

    const { p1: p1After, p2: p2After } = nextRatingStates(
      algorithm,
      p1Before,
      p2Before,
      p1Won ? 1 : 0,
      games.get(k1) ?? 0,
      games.get(k2) ?? 0,
      chain,
    );

    states.set(k1, p1After);
    states.set(k2, p2After);
    lastAt.set(k1, confirmedAt);
    lastAt.set(k2, confirmedAt);
    games.set(k1, (games.get(k1) ?? 0) + 1);
    games.set(k2, (games.get(k2) ?? 0) + 1);

    const changed =
      Math.abs(p1After.rating - (match.player1RatingAfter ?? NaN)) > EPSILON ||
      Math.abs(p2After.rating - (match.player2RatingAfter ?? NaN)) > EPSILON;
    rows.push({
      matchId: match.id,
      p1Id: match.player1Id,
      p2Id: match.player2Id,
      p1Track,
      p2Track,
      p1Before,
      p1After,
      p2Before,
      p2After,
      oldP1After: match.player1RatingAfter,
      oldP2After: match.player2RatingAfter,
      priorLength: prior.length,
      changed,
    });
  }

  const changedRows = rows.filter((r) => r.changed);

  // Invariant: a non-chain set is priced identically under the old and new
  // models, so the replay must reproduce it. The first set that can legitimately
  // differ is the *second* result of a chain. If the very first divergence is
  // not a chain set, the season's stored ratings were not produced by this
  // confirm path (e.g. hand-seeded data) or the replay model is off — refuse
  // rather than rewrite real ratings from an unfaithful basis.
  const firstChanged = changedRows[0];
  const unfaithful = firstChanged != null && firstChanged.priorLength === 0;

  console.log(`Sets whose recomputed rating differs: ${changedRows.length} / ${rows.length}\n`);
  for (const r of changedRows) {
    console.log(
      `${r.matchId}  ${name(r.p1Id)} vs ${name(r.p2Id)}  ` +
        `${name(r.p1Id)} ${r.oldP1After == null ? "?" : n2(r.oldP1After)} -> ${n2(r.p1After.rating)}  ` +
        `${name(r.p2Id)} ${r.oldP2After == null ? "?" : n2(r.oldP2After)} -> ${n2(r.p2After.rating)}`,
    );
  }

  console.log(`\nFinal track ratings (current -> recomputed):`);
  let tracksChanged = 0;
  for (const [k, s] of states) {
    const sep = k.lastIndexOf("::");
    const userId = k.slice(0, sep);
    const track = k.slice(sep + 2) as RatingTrack;
    const u = byId.get(userId);
    if (!u) continue;
    const cur = readTrack(u, track);
    const dRating = s.rating - cur.rating;
    if (Math.abs(dRating) < EPSILON) continue;
    tracksChanged++;
    console.log(`  ${name(userId)} [${track}]  ${n2(cur.rating)} -> ${n2(s.rating)}  ${signed(dRating)}`);
  }
  console.log(`\nPlayers/tracks updated: ${tracksChanged}`);

  if (unfaithful) {
    console.log(
      `\n!! The first differing set (${firstChanged!.matchId}) is not a rematch-chain set, ` +
        `so this replay does not reproduce the stored non-chain ratings.\n` +
        `!! This season's data is not a faithful basis for a full replay (or the replay model is off).`,
    );
    if (apply) {
      throw new Error("refusing to apply: replay does not reproduce non-chain ratings");
    }
  }

  if (!apply) {
    console.log("\nDry run — nothing written. Re-run with --apply to write these changes.");
    return;
  }
  if (changedRows.length === 0) {
    console.log("\nNothing to apply.");
    return;
  }

  await prisma.$transaction(
    async (tx) => {
      for (const r of rows) {
        await tx.ratingMatch.update({
          where: { id: r.matchId },
          data: {
            player1RatingBefore: r.p1Before.rating,
            player1RatingAfter: r.p1After.rating,
            player2RatingBefore: r.p2Before.rating,
            player2RatingAfter: r.p2After.rating,
            ...(isGlicko
              ? {
                  player1RdBefore: r.p1Before.rd,
                  player1RdAfter: r.p1After.rd,
                  player1VolatilityBefore: r.p1Before.volatility,
                  player1VolatilityAfter: r.p1After.volatility,
                  player2RdBefore: r.p2Before.rd,
                  player2RdAfter: r.p2After.rd,
                  player2VolatilityBefore: r.p2Before.volatility,
                  player2VolatilityAfter: r.p2After.volatility,
                }
              : {}),
          },
        });

        // RatingHistory backs the main-ladder chart only; practice/randitto
        // never wrote a row. Update in place when one exists.
        if (r.p1Track === "main") {
          await tx.ratingHistory.updateMany({
            where: { matchId: r.matchId, userId: r.p1Id },
            data: {
              ratingBefore: r.p1Before.rating,
              ratingAfter: r.p1After.rating,
              delta: r.p1After.rating - r.p1Before.rating,
            },
          });
        }
        if (r.p2Track === "main") {
          await tx.ratingHistory.updateMany({
            where: { matchId: r.matchId, userId: r.p2Id },
            data: {
              ratingBefore: r.p2Before.rating,
              ratingAfter: r.p2After.rating,
              delta: r.p2After.rating - r.p2Before.rating,
            },
          });
        }
      }

      for (const [k, s] of states) {
        const sep = k.lastIndexOf("::");
        const userId = k.slice(0, sep);
        const track = k.slice(sep + 2) as RatingTrack;
        const rd = isGlicko ? { ratingDeviation: s.rd, ratingVolatility: s.volatility } : {};
        if (track === "practice") {
          await tx.user.update({
            where: { id: userId },
            data: { practiceRating: s.rating, ...(isGlicko ? { practiceRatingDeviation: s.rd, practiceRatingVolatility: s.volatility } : {}) },
          });
        } else if (track === "randitto") {
          await tx.user.update({
            where: { id: userId },
            data: { randittoRating: s.rating, ...(isGlicko ? { randittoRatingDeviation: s.rd, randittoRatingVolatility: s.volatility } : {}) },
          });
        } else {
          await tx.user.update({ where: { id: userId }, data: { rating: s.rating, ...rd } });
        }
      }
    },
    { timeout: 10 * 60 * 1000, maxWait: 30_000 },
  );

  console.log("\nApplied.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
