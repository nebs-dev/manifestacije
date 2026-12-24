-- Location resolution: one row per distinct place (venue, address, town), the
-- outcome of looking it up and when to try again. Additive only; no existing
-- row changes.

-- CreateEnum
CREATE TYPE "LocationStatus" AS ENUM ('PENDING', 'RESOLVED', 'AMBIGUOUS', 'NO_RESULT', 'PROVIDER_ERROR');

-- CreateTable
CREATE TABLE "LocationResolution" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "venueName" TEXT,
    "address" TEXT,
    "cityName" TEXT NOT NULL,
    "status" "LocationStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "provider" TEXT,
    "placeId" TEXT,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LocationResolution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LocationResolution_key_key" ON "LocationResolution"("key");

-- CreateIndex
CREATE INDEX "LocationResolution_status_nextAttemptAt_idx" ON "LocationResolution"("status", "nextAttemptAt");
