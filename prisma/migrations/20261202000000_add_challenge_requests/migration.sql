-- CreateEnum
CREATE TYPE "ChallengeRequestStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED');

-- CreateTable
CREATE TABLE "ChallengeRequest" (
    "id" TEXT NOT NULL,
    "hostId" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "status" "ChallengeRequestStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "matchId" TEXT,

    CONSTRAINT "ChallengeRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ChallengeRequest_hostId_status_idx" ON "ChallengeRequest"("hostId", "status");

-- CreateIndex
CREATE INDEX "ChallengeRequest_requesterId_status_idx" ON "ChallengeRequest"("requesterId", "status");

-- AddForeignKey
ALTER TABLE "ChallengeRequest" ADD CONSTRAINT "ChallengeRequest_hostId_fkey" FOREIGN KEY ("hostId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChallengeRequest" ADD CONSTRAINT "ChallengeRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One live request per pair, enforced in the database rather than only in the
-- code that creates them: the asker's page can fire the same request twice
-- (a double click, a retried action), and the host should see one row to
-- answer, not two. Partial so the rows a decided request leaves behind never
-- block the pair from asking again later — same shape as
-- RatingLobbyEntry_userId_waiting_key.
CREATE UNIQUE INDEX "ChallengeRequest_hostId_requesterId_pending_key" ON "ChallengeRequest" ("hostId", "requesterId") WHERE "status" = 'PENDING';
