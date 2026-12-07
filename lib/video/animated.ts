import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { del } from "@vercel/blob";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import {
  generateImage,
  generateStructured,
  generateWithReferences,
  synthesizeSpeech,
  transcribeWords,
  type TranscribedWord,
} from "@/lib/blog/openai";
import {
  CLIP_NO_TEXT_RULE,
  DEFAULT_VIDEO_TEXT_MODEL,
  FRAME_SIZE,
  productLabelSpec,
  videoImageModel,
} from "@/lib/video/constants";
import { generateClipVideo } from "@/lib/video/gateway-video";
import { prepareRender, renderVideo } from "@/lib/video/render";
import { toSpoken } from "@/lib/video/script";

// Animated videos (/videos/animado): a 3D animated story in the style of the
// viral supplement ads (a villain with a face for the problem, short shots
// with camera changes, the real tub as the hero, one narrator). Pipeline, in
// the worker:
//   plan (characters + shot list with narration) → one design image per
//   character → [approve characters] → the start image of every shot, with
//   the character designs and the tub photo as references → [approve
//   storyboard] → one continuous narration for the whole video (TTS, read
//   in one go so it sounds natural), whose word timings set where every shot
//   cuts → a Grok clip per shot with ambient sound only → render: cuts,
//   punch-ins, the narration over the ambient sound, subtitles from its words.

export const ANIMATED_PRODUCTS = ["creatina", "inositol", "ninguno"] as const;
export type AnimatedProduct = (typeof ANIMATED_PRODUCTS)[number];
export const ANIMATED_DURATION = { min: 15, max: 60, default: 30 } as const;
export const SHOT_SECONDS = { min: 2, max: 6 } as const;
/** Grok renders 1 to 15 s; a clip is never shorter than this. */
export const CLIP_SECONDS_RANGE = { min: 2, max: 15 } as const;
/** The last shot holds this long after the narrator stops. */
export const NARRATION_TAIL = 0.8;
export const MAX_CHARACTERS = 3;
/** Positions of the frames an animated video stores (VideoFrame.position). */
export const CHARACTER_POSITION = "personaje";
export const SHOT_POSITION = "inicio";
/** How many images or clips run at the same time. */
const CONCURRENCY = 3;

export const ANIMATED_VOICES = { femenina: "marin", masculina: "cedar" } as const;
export type AnimatedVoice = keyof typeof ANIMATED_VOICES;
const VOICE_INSTRUCTIONS =
  "Habla en español de México con acento mexicano natural. Cuentas un cortometraje animado de corrido, como una narradora de cuentos cercana que se lo cuenta a una amiga: cálida, con entonación variada y emoción según la escena, pausas breves y naturales entre frases, ritmo ágil. Nunca leas palabra por palabra ni suenes a anuncio o a voz de computadora.";

/** The look every image and clip is described with. Never a studio or film name. */
export const ANIMATED_STYLE =
  "Stylised 3D animated feature-film still, family animated movie look: soft global illumination, rich saturated colors, appealing expressive characters, subtle subsurface skin shading, detailed textures, cinematic depth of field. Not photoreal, not anime, not 2D, not claymation. Human characters are adults with appealing stylised adult proportions, never children, never chibi.";

export interface AnimatedCharacter {
  name: string;
  role: string;
  look: string;
}

export interface AnimatedShot {
  narration: string;
  image: string;
  action: string;
  camera: string;
  characters: string[];
  productVisible: boolean;
  seconds: number;
}

/** The continuous narration: its length, the word timings and the length of every shot on it. */
export interface AnimatedNarration {
  duration: number;
  seconds: number[];
  words: TranscribedWord[];
}

export interface AnimatedPlan {
  title: string;
  voice: AnimatedVoice;
  characters: AnimatedCharacter[];
  shots: AnimatedShot[];
  /** Set once the narration is recorded (after the storyboard is approved). */
  narration?: AnimatedNarration;
  /** Reel caption and hashtags, written by /api/videos/[id]/caption. */
  caption?: string;
  hashtags?: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Shot count range for a duration: shots of roughly 2.5 to 4.5 seconds. */
export function shotRange(durationSeconds: number): { min: number; max: number } {
  return {
    min: Math.max(4, Math.round(durationSeconds / 4.5)),
    max: Math.max(5, Math.round(durationSeconds / 2.5)),
  };
}

const PLAN_SCHEMA = (range: { min: number; max: number }) => ({
  type: "object",
  additionalProperties: false,
  required: ["title", "voice", "characters", "shots"],
  properties: {
    title: { type: "string", description: "Título corto del video en español." },
    voice: { type: "string", enum: Object.keys(ANIMATED_VOICES), description: "Voz del narrador." },
    characters: {
      type: "array",
      minItems: 1,
      maxItems: MAX_CHARACTERS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "role", "look"],
        properties: {
          name: { type: "string", description: "Short unique name, e.g. \"La Fatiga\" or \"Sofi\"." },
          role: { type: "string", description: "Role in the story in Spanish: villano, protagonista, aliado…" },
          look: {
            type: "string",
            description:
              "English. A precise visual design another artist could redraw identically: species or body type, shape and size, colors, textures and materials, face and eyes, hair, outfit and accessories, one or two signature details. No names of existing characters.",
          },
        },
      },
    },
    shots: {
      type: "array",
      minItems: range.min,
      maxItems: range.max,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["narration", "image", "action", "camera", "characters", "productVisible", "seconds"],
        properties: {
          narration: {
            type: "string",
            description: "Mexican Spanish words the narrator says over this shot (empty when the shot has no narration). Short: it must fit in the shot.",
          },
          image: {
            type: "string",
            description:
              "English. The first frame of the shot as a still: setting, which characters, their poses and expressions, the props and the light. No on-screen text.",
          },
          action: { type: "string", description: "English. The one thing that moves or happens during the shot." },
          camera: {
            type: "string",
            description: "English. Shot size and one camera move, e.g. \"low-angle wide shot, slow push-in\" or \"extreme close-up, static\".",
          },
          characters: { type: "array", items: { type: "string" }, description: "Names of the characters in the shot." },
          productVisible: { type: "boolean", description: "True when the supplement tub appears in the shot." },
          seconds: { type: "integer", minimum: SHOT_SECONDS.min, maximum: SHOT_SECONDS.max },
        },
      },
    },
  },
});

const PRODUCT_NAMES: Record<string, string> = {
  creatina: "the Peach Perfect creatine tub (booty builder™, pink lemonade flavor)",
  inositol: "the Peach Perfect inositol tub (Inositol Multivitamin™, pink lemonade flavor)",
};

const PLAN_INSTRUCTIONS = `You turn a script into the storyboard of a short vertical 3D animated ad, in the style of the viral animated supplement ads on TikTok and Reels: a tiny story with characters, many short shots with camera changes, one narrator.

Story rules:
- Hook in the first shot (0-2 s): the problem is already on screen, ideally as a character with a face (a villain or creature that embodies it), or the protagonist in trouble.
- Then the problem escalates for a few shots, the product arrives near the middle as the turning point, the villain loses, and the story ends on a satisfying payoff with the product in the last shot.
- The supplement tub is a real product prop, never a character: it never has a face, eyes, arms or legs and never talks. Characters can hold it, find it, or it can appear in a heroic hero shot.
- 1 to 3 characters. Keep them consistent: every shot uses the same names, and the visual design lives in each character's look.
- Every shot is one continuous camera move of 2 to 6 seconds; vary shot sizes and angles between consecutive shots (wide, close-up, low angle, over the shoulder, extreme close-up of a detail).
- Never write on-screen text, signs, captions or titles. Never name or imitate existing studios, films or characters.

Narration rules:
- In Mexican Spanish, as one narrator. If the script has quoted lines or narration, use them word for word, in order, spread over the shots; otherwise write it from the script.
- About 2.3 words per second of the total duration, split so each shot's line fits its seconds. A shot may have no narration.
- Health copy: structure/function wording only ("apoya tu energía", "te ayuda a…"). No cures, no medical promises, no numbers or results the script does not state, no before/after body changes.
- Say the brand as "Peach Perfect".

The seconds of all shots add up to the requested duration.`;

/** Plans an animated video: characters and the shot list with narration. */
export async function planAnimatedVideo(input: {
  script: string;
  durationSeconds: number;
  product: string;
  model?: string;
}): Promise<AnimatedPlan> {
  const range = shotRange(input.durationSeconds);
  const { value } = await generateStructured<AnimatedPlan>({
    name: "animated_video_plan",
    schema: PLAN_SCHEMA(range),
    instructions: PLAN_INSTRUCTIONS,
    model: input.model ?? DEFAULT_VIDEO_TEXT_MODEL,
    input: [
      `Total duration: ${input.durationSeconds} seconds, vertical 9:16, ${range.min} to ${range.max} shots.`,
      `Product: ${PRODUCT_NAMES[input.product] ?? "none: no supplement tub appears in any shot"}.`,
      "",
      "SCRIPT:",
      input.script,
    ].join("\n"),
  });
  return normalizeAnimatedPlan(value, input.product);
}

/** Drops unknown character names, clamps the seconds and removes the tub when there is no product. */
export function normalizeAnimatedPlan(plan: AnimatedPlan, product: string): AnimatedPlan {
  const characters = plan.characters.slice(0, MAX_CHARACTERS).map((character) => ({
    name: character.name.trim(),
    role: character.role.trim(),
    look: character.look.trim(),
  }));
  const names = new Set(characters.map((character) => character.name.toLowerCase()));
  return {
    title: plan.title.trim(),
    voice: plan.voice in ANIMATED_VOICES ? plan.voice : "femenina",
    characters,
    shots: plan.shots.map((shot) => ({
      narration: shot.narration.trim(),
      image: shot.image.trim(),
      action: shot.action.trim(),
      camera: shot.camera.trim(),
      characters: shot.characters.filter((name) => names.has(name.trim().toLowerCase())).map((name) => name.trim()),
      productVisible: product !== "ninguno" && shot.productVisible,
      seconds: Math.min(SHOT_SECONDS.max, Math.max(SHOT_SECONDS.min, Math.round(shot.seconds))),
    })),
  };
}

/** The character design image: one full-body view on a plain background, used as a reference afterwards. */
export function buildCharacterPrompt(character: AnimatedCharacter): string {
  return [
    ANIMATED_STYLE,
    `Character design reference: ONE single full-body view of ${character.name} (${character.role}), centered, the whole body visible from head to feet, in a neutral three-quarter pose with a clear expression of the character's personality.`,
    `Design: ${character.look}`,
    "Plain soft light-gray studio background, soft even lighting. Only this character: no other characters, no props, no scenery.",
    "No text, letters, labels, logos or watermarks anywhere in the image.",
  ].join("\n");
}

function characterByName(plan: AnimatedPlan, name: string): { index: number; character: AnimatedCharacter } | null {
  const index = plan.characters.findIndex((character) => character.name.toLowerCase() === name.toLowerCase());
  return index >= 0 ? { index, character: plan.characters[index] } : null;
}

/** The characters of a shot, in reference order (deduplicated, known names only). */
export function shotCharacters(plan: AnimatedPlan, shot: AnimatedShot): Array<{ index: number; character: AnimatedCharacter }> {
  const found = shot.characters
    .map((name) => characterByName(plan, name))
    .filter((row): row is NonNullable<typeof row> => Boolean(row));
  return found.filter((row, position) => found.findIndex((other) => other.index === row.index) === position);
}

/**
 * The start image of a shot. References come in this order: the design image
 * of each character in the shot, then the tub photo when the shot shows it.
 */
export function buildShotFramePrompt(
  plan: AnimatedPlan,
  shot: AnimatedShot,
  references: { characters: number; product: boolean },
  product?: string
): string {
  const cast = shotCharacters(plan, shot);
  return [
    `Vertical 9:16. ${ANIMATED_STYLE}`,
    ...cast.map(({ character }, position) =>
      position < references.characters
        ? `Image ${position + 1} = design of ${character.name}: draw ${character.name} with exactly this design (shape, proportions, colors, textures, face, outfit). Only the pose, expression and angle change.`
        : ""
    ),
    references.product
      ? [
          `Image ${references.characters + 1} = PRODUCT reference: the supplement tub must look exactly like it, label facing the camera, rendered with the scene's lighting.`,
          productLabelSpec(product),
          "The tub is a real product prop, not a character: no face, eyes, arms or legs. Only one tub in the frame.",
        ].join("\n")
      : "No supplement tub, bottle or packaging in the frame.",
    cast.length ? `Characters: ${cast.map(({ character }) => `${character.name}: ${character.look}`).join(" | ")}` : "",
    `Scene: ${shot.image}`,
    `Camera: ${shot.camera} (this is the first frame of the shot).`,
    "Every character keeps natural anatomy for its design: no extra arms, hands, heads or duplicated characters.",
    references.product
      ? "No on-screen text, captions, subtitles, signs or watermarks. The only text in the frame is the tub's own label."
      : "No on-screen text, captions, subtitles, signs, logos or watermarks.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The Grok prompt of a shot: motion and camera only, ambient sound, never voices or text. */
export function buildShotClipPrompt(shot: AnimatedShot, seconds: number): string {
  return [
    CLIP_NO_TEXT_RULE,
    "",
    `Stylised 3D animated feature-film shot, exactly ${seconds} seconds, vertical 9:16. One single continuous shot with no cuts. Keep the exact look of the characters, the scene, the colors and the lighting of the first frame.`,
    `Action: ${shot.action}`,
    `Camera: ${shot.camera}`,
    shot.productVisible
      ? "The supplement tub keeps its exact shape and label from the first frame: it never morphs, never gets a face, never multiplies."
      : "",
    "No new characters or objects appear. Every character keeps its design and natural anatomy: no extra arms, hands or heads.",
    "Sound: only ambient sound and sound effects for the action. No voices, no speech, no dialogue, no narration, no singing, no music.",
    "",
    CLIP_NO_TEXT_RULE,
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Where every shot cuts on the continuous narration. A narrated shot starts
 * when its first word is spoken (found by its position among all the
 * narration words) and lasts until the next narrated shot starts, so the
 * voice never stops between shots. Shots without narration share the time of
 * the narrated shot before them (the first ones, of the one after), split by
 * their planned seconds. The last shot ends NARRATION_TAIL after the voice.
 */
export function buildNarrationTimeline(
  shots: Array<{ narration: string; seconds: number }>,
  words: TranscribedWord[],
  audioDuration: number
): number[] {
  const end = audioDuration + NARRATION_TAIL;
  const counts = shots.map((shot) => wordCount(shot.narration));
  const total = counts.reduce((sum, count) => sum + count, 0);
  const planned = shots.reduce((sum, shot) => sum + shot.seconds, 0) || 1;
  if (!total) return shots.map((shot) => round2((shot.seconds / planned) * end));

  // Start of each narrated shot on the audio.
  const groups: Array<{ members: number[]; start: number }> = [];
  const leading: number[] = [];
  let spoken = 0;
  shots.forEach((_, index) => {
    if (!counts[index]) {
      if (groups.length) groups[groups.length - 1].members.push(index);
      else leading.push(index);
      return;
    }
    let start = 0;
    if (spoken > 0) {
      const position = Math.min(words.length - 1, Math.round((spoken / total) * words.length));
      start = words.length ? words[position].start : (spoken / total) * audioDuration;
      // Never before (or right on top of) the previous cut.
      const previous = groups[groups.length - 1]?.start ?? 0;
      start = Math.min(Math.max(start, previous + 0.8), end - 0.8);
    }
    groups.push({ members: [index], start });
    spoken += counts[index];
  });
  groups[0].members.unshift(...leading);

  const seconds = new Array<number>(shots.length).fill(0);
  groups.forEach((group, position) => {
    const span = (groups[position + 1]?.start ?? end) - group.start;
    const weight = group.members.reduce((sum, index) => sum + shots[index].seconds, 0) || 1;
    for (const index of group.members) seconds[index] = round2((shots[index].seconds / weight) * span);
  });
  return seconds;
}

/** Whole seconds Grok renders for a shot: enough to cover it, within Grok's range. */
export function clipDuration(seconds: number): number {
  return Math.min(CLIP_SECONDS_RANGE.max, Math.max(CLIP_SECONDS_RANGE.min, Math.ceil(seconds)));
}

/** Length of an audio file in seconds (ffprobe ships with ffmpeg in the worker image). */
export function probeDuration(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.on("error", (error) => reject(new Error(`No se pudo ejecutar ffprobe: ${error.message}`)));
    child.on("close", (code) => {
      const value = Number.parseFloat(stdout.trim());
      if (code === 0 && Number.isFinite(value)) resolve(value);
      else reject(new Error(`ffprobe no pudo medir el audio (código ${code})`));
    });
  });
}

async function audioSeconds(audio: Uint8Array): Promise<number> {
  const dir = await mkdtemp(path.join(tmpdir(), "video-narration-"));
  try {
    const file = path.join(dir, "narration.mp3");
    await writeFile(file, audio);
    return await probeDuration(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs the tasks with at most `limit` at a time. */
async function inBatches<T>(items: T[], limit: number, task: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item);
    })
  );
}

const frameKey = (projectId: string, sceneIndex: number, position: string) => ({
  projectId_sceneIndex_position: { projectId, sceneIndex, position },
});

async function generateCharacterImage(projectId: string, plan: AnimatedPlan, index: number) {
  const where = frameKey(projectId, index, CHARACTER_POSITION);
  await prisma.videoFrame.upsert({
    where,
    create: { projectId, sceneIndex: index, position: CHARACTER_POSITION, status: "GENERATING" },
    update: { status: "GENERATING", error: null },
  });
  try {
    const prompt = buildCharacterPrompt(plan.characters[index]);
    const image = await generateImage({ prompt, size: FRAME_SIZE, model: videoImageModel() });
    return await prisma.videoFrame.update({
      where,
      data: { status: "READY", prompt, data: new Uint8Array(image.data), mimeType: image.mimeType, error: null },
    });
  } catch (error) {
    return prisma.videoFrame.update({ where, data: { status: "FAILED", error: errorMessage(error).slice(0, 2000) } });
  }
}

async function generateShotImage(projectId: string, plan: AnimatedPlan, index: number, product: string) {
  const where = frameKey(projectId, index, SHOT_POSITION);
  await prisma.videoFrame.upsert({
    where,
    create: { projectId, sceneIndex: index, position: SHOT_POSITION, status: "GENERATING" },
    update: { status: "GENERATING", error: null },
  });
  try {
    const shot = plan.shots[index];
    const cast = shotCharacters(plan, shot);
    const designs = await prisma.videoFrame.findMany({
      where: { projectId, position: CHARACTER_POSITION, sceneIndex: { in: cast.map((row) => row.index) }, status: "READY" },
    });
    const characterRefs = cast
      .map((row) => designs.find((design) => design.sceneIndex === row.index))
      .filter((design): design is NonNullable<typeof design> => Boolean(design?.data));
    if (characterRefs.length !== cast.length) throw new Error("Falta la imagen de un personaje");
    const tub = shot.productVisible
      ? await prisma.videoReference.findUnique({ where: { product_kind: { product, kind: "producto" } } })
      : null;
    if (shot.productVisible && !tub) throw new Error(`Falta la foto del bote de ${product} en Fotos de referencia`);
    const references = [
      ...characterRefs.map((design) => ({ data: design.data!, mimeType: design.mimeType ?? "image/webp" })),
      ...(tub ? [{ data: tub.data, mimeType: tub.mimeType }] : []),
    ];
    const prompt = buildShotFramePrompt(plan, shot, { characters: characterRefs.length, product: Boolean(tub) }, product);
    const image = references.length
      ? await generateWithReferences({ prompt, references, size: FRAME_SIZE, model: videoImageModel() })
      : await generateImage({ prompt, size: FRAME_SIZE, model: videoImageModel() });
    return await prisma.videoFrame.update({
      where,
      data: { status: "READY", prompt, data: new Uint8Array(image.data), mimeType: image.mimeType, error: null },
    });
  } catch (error) {
    return prisma.videoFrame.update({ where, data: { status: "FAILED", error: errorMessage(error).slice(0, 2000) } });
  }
}

/**
 * Records the whole narration in one TTS call and finds where each shot cuts
 * on it (whisper word timings). Without any narration the shots keep their
 * planned length, scaled to the duration.
 */
async function generateNarration(projectId: string, plan: AnimatedPlan): Promise<AnimatedPlan> {
  const text = plan.shots
    .map((shot) => toSpoken(shot.narration))
    .filter(Boolean)
    .join(" ");
  let audio: Uint8Array | null = null;
  let narration: AnimatedNarration;
  if (!text) {
    const duration = plan.shots.reduce((sum, shot) => sum + shot.seconds, 0);
    narration = { duration, seconds: buildNarrationTimeline(plan.shots, [], duration - NARRATION_TAIL), words: [] };
  } else {
    audio = await synthesizeSpeech({
      text,
      voice: ANIMATED_VOICES[plan.voice] ?? ANIMATED_VOICES.femenina,
      instructions: VOICE_INSTRUCTIONS,
    });
    const duration = await audioSeconds(audio);
    const words = await transcribeWords({
      audio,
      filename: "narracion.mp3",
      mimeType: "audio/mpeg",
      language: "es",
      prompt: text.slice(0, 700),
    });
    narration = { duration, seconds: buildNarrationTimeline(plan.shots, words, duration), words };
  }
  const next = { ...plan, narration };
  await prisma.videoProject.update({
    where: { id: projectId },
    data: {
      directPlan: next as unknown as Prisma.InputJsonValue,
      narrationAudio: audio ? new Uint8Array(audio) : null,
      narrationMimeType: audio ? "audio/mpeg" : null,
    },
  });
  return next;
}

/** The Grok clip of a shot, long enough to cover its time on the narration. */
async function generateShotClip(projectId: string, plan: AnimatedPlan, index: number) {
  const where = { projectId_sceneIndex: { projectId, sceneIndex: index } };
  await prisma.videoClip.upsert({
    where,
    create: { projectId, sceneIndex: index, status: "GENERATING" },
    update: { status: "GENERATING", error: null },
  });
  try {
    const shot = plan.shots[index];
    const seconds = plan.narration?.seconds[index] ?? shot.seconds;
    const duration = clipDuration(seconds);
    const prompt = buildShotClipPrompt(shot, duration);
    await prisma.videoClip.update({ where, data: { prompt, seconds } });

    const frame = await prisma.videoFrame.findUnique({ where: frameKey(projectId, index, SHOT_POSITION) });
    if (frame?.status !== "READY" || !frame.data) throw new Error(`Falta la imagen de la toma ${index + 1}`);
    const video = await generateClipVideo({
      prompt,
      frame: frame.data,
      frameMimeType: frame.mimeType ?? "image/webp",
      duration,
      name: `${projectId}-toma-${index + 1}`,
    });
    return await prisma.videoClip.update({
      where,
      data: { status: "READY", data: new Uint8Array(video), mimeType: "video/mp4", error: null },
    });
  } catch (error) {
    return prisma.videoClip.update({ where, data: { status: "FAILED", error: errorMessage(error).slice(0, 2000) } });
  }
}

export type AnimatedRunResult = "AWAITING_CHARACTERS" | "AWAITING_STORYBOARD" | "READY" | "FAILED";

/**
 * Runs (or resumes) an animated video. Steps already done are kept, so a
 * retry picks up where it stopped. It stops after the character designs and
 * after the storyboard until each is approved.
 */
export async function runAnimatedVideo(projectId: string): Promise<AnimatedRunResult> {
  const project = await prisma.videoProject.findUniqueOrThrow({
    where: { id: projectId },
    include: { frames: { select: { sceneIndex: true, position: true, status: true } }, clips: { select: { sceneIndex: true, status: true } } },
  });
  if (project.mode !== "animado" || !project.directScript) throw new Error("No es un video animado");
  await prisma.videoProject.update({ where: { id: projectId }, data: { error: null } });
  try {
    let plan = project.directPlan as AnimatedPlan | null;
    if (!plan?.shots?.length) {
      plan = await planAnimatedVideo({
        script: project.directScript,
        durationSeconds: project.durationSeconds ?? ANIMATED_DURATION.default,
        product: project.product,
        model: project.model ?? undefined,
      });
      await prisma.videoProject.update({
        where: { id: projectId },
        data: { directPlan: plan as unknown as Prisma.InputJsonValue },
      });
    }
    const current = plan;
    const ready = (position: string, index: number) =>
      project.frames.some((frame) => frame.position === position && frame.sceneIndex === index && frame.status === "READY");

    // 1. Character designs.
    const missingCharacters = current.characters.map((_, index) => index).filter((index) => !ready(CHARACTER_POSITION, index));
    await inBatches(missingCharacters, CONCURRENCY, async (index) => {
      await generateCharacterImage(projectId, current, index);
    });
    const characters = await prisma.videoFrame.findMany({ where: { projectId, position: CHARACTER_POSITION } });
    const failedCharacter = characters.find((frame) => frame.status !== "READY");
    if (failedCharacter) throw new Error(`Falló el personaje ${failedCharacter.sceneIndex + 1}: ${failedCharacter.error ?? ""}`);
    if (!project.imageApprovedAt) return "AWAITING_CHARACTERS";

    // 2. Storyboard: the start image of every shot.
    const missingShots = current.shots.map((_, index) => index).filter((index) => !ready(SHOT_POSITION, index));
    await inBatches(missingShots, CONCURRENCY, async (index) => {
      await generateShotImage(projectId, current, index, project.product);
    });
    const shots = await prisma.videoFrame.findMany({ where: { projectId, position: SHOT_POSITION } });
    const failedShot = shots.find((frame) => frame.status !== "READY");
    if (failedShot) throw new Error(`Falló la imagen de la toma ${failedShot.sceneIndex + 1}: ${failedShot.error ?? ""}`);
    if (!project.storyboardApprovedAt) return "AWAITING_STORYBOARD";

    // 3. The narration, which sets where every shot cuts.
    const timed = current.narration?.seconds?.length === current.shots.length ? current : await generateNarration(projectId, current);

    // 4. The clip of every shot.
    const readyClips = new Set(project.clips.filter((clip) => clip.status === "READY").map((clip) => clip.sceneIndex));
    const missingClips = current.shots.map((_, index) => index).filter((index) => !readyClips.has(index));
    await inBatches(missingClips, CONCURRENCY, async (index) => {
      await generateShotClip(projectId, timed, index);
    });
    const clips = await prisma.videoClip.findMany({ where: { projectId }, select: { sceneIndex: true, status: true, error: true } });
    const failedClip = clips.find((clip) => clip.status !== "READY");
    if (failedClip) throw new Error(`Falló el clip de la toma ${failedClip.sceneIndex + 1}: ${failedClip.error ?? ""}`);

    // 5. Final video.
    await prepareRender(projectId);
    const render = await renderVideo(projectId);
    if (render.status !== "READY") throw new Error(`No se pudo unir el video: ${render.error ?? ""}`);
    return "READY";
  } catch (error) {
    await prisma.videoProject.update({ where: { id: projectId }, data: { error: errorMessage(error).slice(0, 2000) } });
    return "FAILED";
  }
}

export type AnimatedResetTarget =
  | { kind: "plan" }
  | { kind: "character"; index: number }
  | { kind: "shot-image"; index: number }
  | { kind: "clip"; index: number }
  | { kind: "narration" };

async function dropRender(projectId: string) {
  const render = await prisma.videoRender.findUnique({ where: { projectId } });
  if (render?.videoUrl) await del(render.videoUrl).catch(() => {});
  await prisma.videoRender.deleteMany({ where: { projectId } });
}

/**
 * Marks what has to be redone before a rerun. A new character design redoes
 * every shot image (they were drawn from it) and asks for both approvals
 * again; a new shot image redoes that shot's clip; a new clip or a new
 * narration keeps everything else.
 */
export async function resetAnimatedVideo(projectId: string, target: AnimatedResetTarget) {
  if (target.kind === "plan") {
    await prisma.videoFrame.deleteMany({ where: { projectId } });
    await prisma.videoClip.deleteMany({ where: { projectId } });
    await prisma.videoProject.update({
      where: { id: projectId },
      data: {
        directPlan: Prisma.DbNull,
        imageApprovedAt: null,
        storyboardApprovedAt: null,
        narrationAudio: null,
        narrationMimeType: null,
      },
    });
  }
  if (target.kind === "character") {
    await prisma.videoFrame.deleteMany({
      where: {
        projectId,
        OR: [{ position: CHARACTER_POSITION, sceneIndex: target.index }, { position: SHOT_POSITION }],
      },
    });
    await prisma.videoClip.deleteMany({ where: { projectId } });
    await prisma.videoProject.update({ where: { id: projectId }, data: { imageApprovedAt: null, storyboardApprovedAt: null } });
  }
  if (target.kind === "shot-image") {
    await prisma.videoFrame.deleteMany({ where: { projectId, position: SHOT_POSITION, sceneIndex: target.index } });
    await prisma.videoClip.deleteMany({ where: { projectId, sceneIndex: target.index } });
  }
  if (target.kind === "narration") {
    // Clips already made are kept: the render trims them, or holds their last
    // frame when a shot now runs longer.
    const project = await prisma.videoProject.findUniqueOrThrow({ where: { id: projectId }, select: { directPlan: true } });
    const plan = { ...((project.directPlan ?? {}) as unknown as AnimatedPlan) };
    delete plan.narration;
    await prisma.videoProject.update({
      where: { id: projectId },
      data: { directPlan: plan as unknown as Prisma.InputJsonValue, narrationAudio: null, narrationMimeType: null },
    });
  }
  if (target.kind === "clip") {
    // Not PENDING: the panel reads PENDING as "generating" and would lock if
    // the rerun stopped before reaching this shot. Any status but READY is redone.
    await prisma.videoClip.updateMany({
      where: { projectId, sceneIndex: target.index },
      data: { status: "FAILED", data: null, mimeType: null, error: null },
    });
  }
  await dropRender(projectId);
}
