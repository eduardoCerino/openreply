import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { del, put } from "@vercel/blob";
import { prisma } from "@/lib/db/client";
import { transcribeWords, type TranscribedWord } from "@/lib/blog/openai";
import { CLIP_SECONDS } from "@/lib/video/constants";
import type { VideoScript } from "@/lib/video/prompt";
import { buildAss, expectedSpeech, groupCaptions } from "@/lib/video/subtitles";

// Phase 4: join the scene clips into the final 9:16 video with ffmpeg (in the
// worker image) and store it in Vercel Blob. Instagram downloads Reels from a
// public video_url, and a Vercel function cannot serve a file over 4.5 MB.
// With project.subtitles on, the joined video is transcribed (whisper-1, word
// timings) and re-encoded with the captions burned in (lib/video/subtitles.ts).
// Animated videos (lib/video/animated.ts) first cut each shot to its length,
// with a punch-in halfway through longer shots, and lay the narrator over the
// clip's ambient sound; their subtitles come from the clean narration.

/**
 * Seconds of each clip, in order: the 5-second scenes of a scripted video, or
 * the segments of a direct one (lib/video/direct DirectPlan).
 */
export function clipSeconds(project: { script: unknown; directPlan: unknown }): number[] {
  const plan = project.directPlan as { segments?: Array<{ seconds: number }>; shots?: Array<{ seconds: number }> } | null;
  if (plan?.segments?.length) return plan.segments.map((segment) => segment.seconds);
  if (plan?.shots?.length) return plan.shots.map((shot) => shot.seconds);
  const script = project.script as VideoScript | null;
  return (script?.scenes ?? []).map(() => CLIP_SECONDS);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * ffmpeg arguments that normalize every clip (720x1280, 30 fps, 48 kHz stereo)
 * and concatenate them, re-encoded to Instagram's Reels spec: H.264 yuv420p,
 * AAC 128 kbps, moov atom at the front.
 */
export function buildFfmpegArgs(inputs: string[], output: string): string[] {
  const filters = inputs.map(
    (_, i) =>
      `[${i}:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}];` +
      `[${i}:a]aresample=48000,aformat=channel_layouts=stereo[a${i}]`
  );
  const chain = inputs.map((_, i) => `[v${i}][a${i}]`).join("");
  return [
    "-y",
    ...inputs.flatMap((input) => ["-i", input]),
    "-filter_complex",
    `${filters.join(";")};${chain}concat=n=${inputs.length}:v=1:a=1[v][a]`,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "21",
    "-profile:v",
    "high",
    "-g",
    "60",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ar",
    "48000",
    "-movflags",
    "+faststart",
    output,
  ];
}

/** Re-encodes the joined video with the subtitles drawn on it (run with cwd = the .ass folder). */
export function buildSubtitleArgs(input: string, subtitles: string, output: string): string[] {
  return [
    "-y",
    "-i",
    input,
    "-vf",
    `subtitles=${subtitles}`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-profile:v",
    "high",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "60",
    "-c:a",
    "copy",
    "-movflags",
    "+faststart",
    output,
  ];
}

/** Shots this long or longer cut to a closer framing halfway (a second "camera"). */
export const PUNCH_IN_MIN_SECONDS = 4;
/** Volume of the clip's own ambient sound under the narrator. */
export const AMBIENT_VOLUME = 0.3;

/**
 * One animated shot, cut to its exact length: the clip (frozen on its last
 * frame if it runs short), a 1.2x punch-in for the second half of longer
 * shots, and the narration over the clip's ambient sound. Without narration
 * the second input is a silent track (lavfi anullsrc).
 */
export function buildShotArgs(input: {
  video: string;
  narration: string | null;
  seconds: number;
  ambient: boolean;
  output: string;
}): string[] {
  const seconds = input.seconds;
  const half = Math.round((seconds / 2) * 100) / 100;
  const base =
    `[0:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=30,format=yuv420p,` +
    `tpad=stop_mode=clone:stop_duration=${seconds},trim=duration=${seconds},setpts=PTS-STARTPTS`;
  const video =
    seconds >= PUNCH_IN_MIN_SECONDS
      ? `${base},split[wide][close];[wide]trim=duration=${half},setpts=PTS-STARTPTS[w];` +
        `[close]trim=start=${half},setpts=PTS-STARTPTS,scale=864:1536,crop=720:1280,setsar=1[c];[w][c]concat=n=2:v=1:a=0[v]`
      : `${base}[v]`;
  const voice = `[1:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${seconds}`;
  const audio = input.ambient
    ? `[0:a]aresample=48000,aformat=channel_layouts=stereo,volume=${AMBIENT_VOLUME},apad,atrim=duration=${seconds}[amb];` +
      `${voice}[voz];[amb][voz]amix=inputs=2:duration=first:normalize=0[a]`
    : `${voice}[a]`;
  return [
    "-y",
    "-i",
    input.video,
    ...(input.narration ? ["-i", input.narration] : ["-f", "lavfi", "-t", String(seconds), "-i", "anullsrc=r=48000:cl=stereo"]),
    "-filter_complex",
    `${video};${audio}`,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-t",
    String(seconds),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ar",
    "48000",
    input.output,
  ];
}

/** Moves each shot's word timings to where the shot starts in the final video. */
export function offsetWords(shots: Array<{ words: TranscribedWord[]; start: number }>): TranscribedWord[] {
  return shots.flatMap((shot) =>
    shot.words.map((word) => ({ word: word.word, start: word.start + shot.start, end: word.end + shot.start }))
  );
}

function hasAudioStream(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.on("error", () => resolve(false));
    child.on("close", () => resolve(stdout.trim().length > 0));
  });
}

interface AnimatedClip {
  sceneIndex: number;
  data: Uint8Array | null;
  audio: Uint8Array | null;
  seconds: number | null;
}

/**
 * Builds every animated shot and joins them. Returns the joined file, its
 * length and the narration's word timings for the subtitles.
 */
async function renderAnimatedShots(
  dir: string,
  clips: AnimatedClip[],
  narrations: string[],
  withSubtitles: boolean
): Promise<{ output: string; seconds: number; words: TranscribedWord[] }> {
  const inputs: string[] = [];
  const timed: Array<{ words: TranscribedWord[]; start: number }> = [];
  let start = 0;
  for (const clip of clips) {
    const name = `toma-${String(clip.sceneIndex + 1).padStart(2, "0")}`;
    const video = path.join(dir, `${name}-clip.mp4`);
    await writeFile(video, clip.data!);
    let narration: string | null = null;
    if (clip.audio?.length) {
      narration = path.join(dir, `${name}-voz.mp3`);
      await writeFile(narration, clip.audio);
    }
    const seconds = clip.seconds ?? 3;
    const output = path.join(dir, `${name}.mp4`);
    await runFfmpeg(buildShotArgs({ video, narration, seconds, ambient: await hasAudioStream(video), output }));
    inputs.push(output);
    if (withSubtitles && clip.audio?.length) {
      const words = await transcribeWords({
        audio: clip.audio,
        filename: `${name}.mp3`,
        mimeType: "audio/mpeg",
        language: "es",
        prompt: narrations[clip.sceneIndex] || undefined,
      });
      timed.push({ words, start });
    }
    start += seconds;
  }
  const output = path.join(dir, "final.mp4");
  await runFfmpeg(buildFfmpegArgs(inputs, output));
  return { output, seconds: start, words: offsetWords(timed) };
}

/** Burns captions built from word timings into the video. */
async function burnWords(dir: string, input: string, words: TranscribedWord[]): Promise<string> {
  const captions = groupCaptions(words);
  if (!captions.length) return input;
  await writeFile(path.join(dir, "subs.ass"), buildAss(captions));
  const output = path.join(dir, "final-subtitulado.mp4");
  await runFfmpeg(buildSubtitleArgs(input, "subs.ass", output), dir);
  return output;
}

/** What the video should say, to guide the transcription. */
function spokenText(project: { mode: string; directScript: string | null; script: unknown }): string {
  if (project.mode === "directo") return expectedSpeech(project.directScript ?? "");
  const script = project.script as VideoScript | null;
  return (script?.scenes ?? []).map((scene) => scene.voiceover).join(" ").slice(0, 700);
}

/**
 * Transcribes the joined video and burns the captions in. Returns the
 * subtitled file, or the input unchanged when nothing is spoken.
 */
async function addSubtitles(dir: string, input: string, guide: string): Promise<string> {
  const audio = path.join(dir, "audio.m4a");
  await runFfmpeg(["-y", "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "64k", audio]);
  const words = await transcribeWords({
    audio: await readFile(audio),
    filename: "audio.m4a",
    mimeType: "audio/mp4",
    language: "es",
    prompt: guide || undefined,
  });
  return burnWords(dir, input, words);
}

function runFfmpeg(args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"], cwd });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on("error", (error) =>
      reject(new Error(`No se pudo ejecutar ffmpeg (¿está instalado en el worker?): ${error.message}`))
    );
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg terminó con código ${code}: ${stderr.trim().split("\n").slice(-3).join(" ")}`));
    });
  });
}

/** Marks the final video as pending; every scene clip must be ready. */
export async function prepareRender(projectId: string) {
  const project = await prisma.videoProject.findUniqueOrThrow({
    where: { id: projectId },
    include: { clips: { where: { status: "READY" }, select: { sceneIndex: true } } },
  });
  const seconds = clipSeconds(project);
  if (!seconds.length) throw new Error("El proyecto no tiene guion");
  const ready = new Set(project.clips.map((clip) => clip.sceneIndex));
  const missing = seconds.map((_, index) => index).filter((index) => !ready.has(index));
  if (missing.length) {
    throw new Error(`Faltan los clips de la escena ${missing.map((index) => index + 1).join(", ")}`);
  }
  return prisma.videoRender.upsert({
    where: { projectId },
    create: { projectId, status: "PENDING" },
    update: { status: "PENDING", error: null },
  });
}

export async function renderVideo(projectId: string) {
  const render = await prisma.videoRender.update({
    where: { projectId },
    data: { status: "RENDERING", error: null },
  });
  const dir = await mkdtemp(path.join(tmpdir(), "video-render-"));
  try {
    const project = await prisma.videoProject.findUniqueOrThrow({ where: { id: projectId } });
    const seconds = clipSeconds(project);
    const sceneCount = seconds.length;
    const clips = await prisma.videoClip.findMany({
      where: { projectId, status: "READY", sceneIndex: { lt: sceneCount } },
      orderBy: { sceneIndex: "asc" },
    });
    if (!sceneCount || clips.length !== sceneCount || clips.some((clip) => !clip.data)) {
      throw new Error("Faltan clips listos para unir el video");
    }

    let finalFile: string;
    let totalSeconds = seconds.reduce((total, value) => total + value, 0);
    if (project.mode === "animado") {
      const plan = project.directPlan as { shots?: Array<{ narration?: string }> } | null;
      const narrations = (plan?.shots ?? []).map((shot) => shot.narration ?? "");
      const joined = await renderAnimatedShots(dir, clips, narrations, project.subtitles);
      totalSeconds = joined.seconds;
      finalFile = project.subtitles ? await burnWords(dir, joined.output, joined.words) : joined.output;
    } else {
      const inputs: string[] = [];
      for (const clip of clips) {
        const file = path.join(dir, `escena-${String(clip.sceneIndex + 1).padStart(2, "0")}.mp4`);
        await writeFile(file, clip.data!);
        inputs.push(file);
      }
      const output = path.join(dir, "final.mp4");
      await runFfmpeg(buildFfmpegArgs(inputs, output));
      finalFile = project.subtitles ? await addSubtitles(dir, output, spokenText(project)) : output;
    }
    const video = await readFile(finalFile);

    const blob = await put(`videos/${projectId}.mp4`, video, {
      access: "public",
      contentType: "video/mp4",
      addRandomSuffix: true,
    });
    if (render.videoUrl) await del(render.videoUrl).catch(() => {});
    return await prisma.videoRender.update({
      where: { projectId },
      data: {
        status: "READY",
        videoUrl: blob.url,
        sizeBytes: video.length,
        durationSeconds: totalSeconds,
        error: null,
      },
    });
  } catch (error) {
    return prisma.videoRender.update({
      where: { projectId },
      data: { status: "FAILED", error: errorMessage(error).slice(0, 2000) },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
