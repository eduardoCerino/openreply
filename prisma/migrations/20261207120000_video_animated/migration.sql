-- Additive only: animated videos (lib/video/animated.ts).
ALTER TABLE "VideoProject" ADD COLUMN "storyboardApprovedAt" TIMESTAMP(3);
ALTER TABLE "VideoClip" ADD COLUMN "audio" BYTEA;
ALTER TABLE "VideoClip" ADD COLUMN "audioMimeType" TEXT;
ALTER TABLE "VideoClip" ADD COLUMN "seconds" DOUBLE PRECISION;
