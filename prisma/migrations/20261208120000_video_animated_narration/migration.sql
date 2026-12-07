-- Additive only: one continuous narration per animated video.
ALTER TABLE "VideoProject" ADD COLUMN "narrationAudio" BYTEA;
ALTER TABLE "VideoProject" ADD COLUMN "narrationMimeType" TEXT;
