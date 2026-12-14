import { del } from "@vercel/blob";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { generateImage, generateStructured, generateWithReferences } from "@/lib/blog/openai";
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
// viral supplement ads (a villain with a face for the problem, told in as
// few long shots as possible, the real tub as the hero, characters that talk and a
// narrator). Pipeline, in the worker:
//   plan (characters with their look and voice + shot list with dialogue) →
//   one design image per character → [approve characters] → the start image
//   of every shot, with the character designs and the tub photo as
//   references → [approve storyboard] → a Grok clip per shot that speaks its
//   own lines (each voice described the same way in every shot, the delivery
//   and expressions changing with the dialogue) → render: cuts, punch-ins,
//   subtitles transcribed from the joined audio.

export const ANIMATED_PRODUCTS = ["creatina", "inositol", "ninguno"] as const;
export type AnimatedProduct = (typeof ANIMATED_PRODUCTS)[number];
/**
 * The script sets the length. As few shots as possible: each one is a single
 * Grok clip of up to 15 s, so a 25 s story is 2 shots. More only for a long
 * script or a change of place.
 */
export const SHOT_COUNT = { min: 1, max: 8 } as const;
export const SHOT_SECONDS = { min: 3, max: 15 } as const;
/** Words that fit in one shot at WORDS_PER_SECOND, leaving a beat at the end. */
export const MAX_SHOT_WORDS = 32;
/** Speaking pace the shot lengths are planned with (words per second). */
export const WORDS_PER_SECOND = 2.5;
export const MAX_CHARACTERS = 3;
export const MAX_LINES_PER_SHOT = 8;
/** Speaker of the off-screen lines. */
export const NARRATOR = "Narrador";
/** Positions of the frames an animated video stores (VideoFrame.position). */
export const CHARACTER_POSITION = "personaje";
export const SHOT_POSITION = "inicio";
/** How many images or clips run at the same time. */
const CONCURRENCY = 3;
const DEFAULT_NARRATOR_VOICE =
  "Warm, expressive adult female storyteller voice, natural Mexican Spanish accent, friendly and lively.";

/** The look every image and clip is described with. Never a studio or film name. */
export const ANIMATED_STYLE =
  "Stylised 3D animated feature-film still, family animated movie look: soft global illumination, rich saturated colors, appealing expressive characters, subtle subsurface skin shading, detailed textures, cinematic depth of field. Not photoreal, not anime, not 2D, not claymation. Human characters are adults with appealing stylised adult proportions, never children, never chibi.";

export interface AnimatedCharacter {
  name: string;
  role: string;
  look: string;
  /** How the character sounds, repeated in every clip so the voice stays the same. */
  voice: string;
}

export interface AnimatedLine {
  /** A character's name, or NARRATOR for an off-screen line. */
  speaker: string;
  text: string;
  /** Emotion, tone, pace and volume, with the matching face and body language. */
  delivery: string;
}

export interface AnimatedShot {
  lines: AnimatedLine[];
  image: string;
  action: string;
  camera: string;
  characters: string[];
  productVisible: boolean;
  seconds: number;
}

export interface AnimatedPlan {
  title: string;
  narratorVoice: string;
  characters: AnimatedCharacter[];
  shots: AnimatedShot[];
  /** Reel caption and hashtags, written by /api/videos/[id]/caption. */
  caption?: string;
  hashtags?: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const PLAN_SCHEMA = (range: { min: number; max: number }) => ({
  type: "object",
  additionalProperties: false,
  required: ["title", "narratorVoice", "characters", "shots"],
  properties: {
    title: { type: "string", description: "Título corto del video en español." },
    narratorVoice: {
      type: "string",
      description:
        "English. The off-screen narrator's voice: gender, age, pitch, timbre, energy and a natural Mexican Spanish accent. The same for the whole video.",
    },
    characters: {
      type: "array",
      minItems: 1,
      maxItems: MAX_CHARACTERS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "role", "look", "voice"],
        properties: {
          name: { type: "string", description: "Short unique name, e.g. \"La Fatiga\" or \"Sofi\"." },
          role: { type: "string", description: "Role in the story in Spanish: villano, protagonista, aliado…" },
          look: {
            type: "string",
            description:
              "English. A precise visual design another artist could redraw identically: species or body type, shape and size, colors, textures and materials, face and eyes, hair, outfit and accessories, one or two signature details. No names of existing characters.",
          },
          voice: {
            type: "string",
            description:
              "English. How the character sounds, distinct from the others: gender, apparent age, pitch, timbre (raspy, squeaky, velvety…), usual attitude, and a natural Mexican Spanish accent. The same in every shot.",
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
        required: ["lines", "image", "action", "camera", "characters", "productVisible", "seconds"],
        properties: {
          lines: {
            type: "array",
            maxItems: MAX_LINES_PER_SHOT,
            description: "What is said in this shot, in order (empty for a silent shot).",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["speaker", "text", "delivery"],
              properties: {
                speaker: { type: "string", description: `A character's exact name, or "${NARRATOR}" for the off-screen narrator.` },
                text: { type: "string", description: "Mexican Spanish words, short and natural (at most about 15 words)." },
                delivery: {
                  type: "string",
                  description:
                    "English. How this line is said and acted: emotion, tone, pace and volume, plus the speaker's facial expression and body language (for the narrator, only the voice), e.g. \"smug and teasing, slow, low voice; narrowed eyes, sly grin, arms crossed\".",
                },
              },
            },
          },
          image: {
            type: "string",
            description:
              "English. The first frame of the shot as a still: setting, which characters, their poses and the expressions of the first line's emotion, the props and the light. No on-screen text.",
          },
          action: { type: "string", description: "English. What happens during the shot besides the speaking: its beats in order, in one place." },
          camera: {
            type: "string",
            description: "English. Shot size and one camera move, e.g. \"low-angle wide shot, slow push-in\" or \"extreme close-up, static\".",
          },
          characters: { type: "array", items: { type: "string" }, description: "Names of the characters on screen, speakers included." },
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

const PLAN_INSTRUCTIONS = `You turn a script into the storyboard of a short vertical 3D animated ad, in the style of the viral animated supplement ads on TikTok and Reels: a tiny story with characters who talk, many short shots with camera changes, and an off-screen narrator when it helps.

Story rules:
- Hook in the first 2 seconds: the problem is already on screen, ideally as a character with a face (a villain or creature that embodies it), or the protagonist in trouble.
- Then the problem escalates, the product arrives near the middle as the turning point, the villain loses, and the story ends on a satisfying payoff with the product visible at the end.
- The supplement tub is a real product prop, never a character: it never has a face, eyes, arms or legs and never talks. Characters can hold it, find it, or it can appear in a heroic hero shot.
- 1 to 3 characters. Keep them consistent: every shot uses the same names; the look and the voice of each character live in its description.
- AS FEW SHOTS AS POSSIBLE. Each shot is one continuous clip of up to ${SHOT_SECONDS.max} seconds that plays several beats of the story in the same place, with one smooth camera move. Fill a shot up to ${SHOT_SECONDS.max} s (about ${MAX_SHOT_WORDS} spoken words) before starting another; start a new shot only when that one is full or the story moves to another place. A story under ${SHOT_SECONDS.max} s is 1 shot, under ${SHOT_SECONDS.max * 2} s is 2 shots.
- The action of a long shot is a short sequence of beats in order (e.g. "the villain jumps on her back and laughs; she reaches for the tub on the bench and drinks; the villain is flung away"), and both the tub and every character it needs are already in the first frame or within reach.
- When there are 2 or more shots, the second uses a different shot size or angle.
- Never write on-screen text, signs, captions or titles. Never name or imitate existing studios, films or characters.

Dialogue rules (the video model speaks every line itself, with lip sync):
- All speech in natural Mexican Spanish. Lines the script gives to a character (e.g. "INSULINA: …") are spoken by that character word for word; narrator lines and quoted lines without a speaker go to "${NARRATOR}" word for word, in order. Without lines in the script, write short, punchy dialogue and narration from it.
- A speaking character is on screen in that shot, facing the camera enough for the mouth to be seen. The narrator is never on screen.
- A shot holds the lines of all its beats, in order, at most about ${MAX_SHOT_WORDS} words in total; a shot may be silent.
- Every line has a delivery that acts it: emotion, tone, pace and volume, plus the face and body language that go with it. Let the emotion change with the story (smug and mocking → shocked → panicked; calm and confident for the hero; relieved and happy at the end).
- Health copy: structure/function wording only ("apoya tu energía", "te ayuda a…"). No cures, no medical promises, no numbers or results the script does not state, no before/after body changes.
- Say the brand as "Peach Perfect".

Length: the script sets it. Tell exactly the story it tells, without padding or cutting it short. Each shot's seconds fit its lines at about ${WORDS_PER_SECOND} words per second plus a beat, never more than ${SHOT_SECONDS.max}.`;

/** Plans an animated video: characters (look and voice) and the shot list with dialogue. */
export async function planAnimatedVideo(input: {
  script: string;
  product: string;
  model?: string;
}): Promise<AnimatedPlan> {
  const { value } = await generateStructured<AnimatedPlan>({
    name: "animated_video_plan",
    schema: PLAN_SCHEMA(SHOT_COUNT),
    instructions: PLAN_INSTRUCTIONS,
    model: input.model ?? DEFAULT_VIDEO_TEXT_MODEL,
    input: [
      "Vertical 9:16. As few shots as possible (one per 15 seconds of story).",
      `Product: ${PRODUCT_NAMES[input.product] ?? "none: no supplement tub appears in any shot"}.`,
      "",
      "SCRIPT:",
      input.script,
    ].join("\n"),
  });
  return normalizeAnimatedPlan(value, input.product);
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** Seconds a shot needs: its planned length, or enough to say its lines with a beat to spare. */
export function shotSeconds(shot: { lines: AnimatedLine[]; seconds: number }): number {
  const words = shot.lines.reduce((sum, line) => sum + wordCount(line.text), 0);
  const needed = words ? Math.ceil(words / WORDS_PER_SECOND + 1) : 0;
  return Math.min(SHOT_SECONDS.max, Math.max(SHOT_SECONDS.min, Math.round(shot.seconds), needed));
}

/**
 * Cleans the plan: known speakers only (anyone else is the narrator), every
 * speaking character on screen, seconds that fit the lines, no tub without a
 * product.
 */
export function normalizeAnimatedPlan(plan: AnimatedPlan, product: string): AnimatedPlan {
  const characters = plan.characters.slice(0, MAX_CHARACTERS).map((character) => ({
    name: character.name.trim(),
    role: character.role.trim(),
    look: character.look.trim(),
    voice: (character.voice ?? "").trim(),
  }));
  const canonical = (name: string) =>
    characters.find((character) => character.name.toLowerCase() === name.trim().toLowerCase())?.name ?? null;
  return {
    title: plan.title.trim(),
    narratorVoice: (plan.narratorVoice ?? "").trim() || DEFAULT_NARRATOR_VOICE,
    characters,
    shots: plan.shots.map((shot) => {
      const lines = (shot.lines ?? [])
        .slice(0, MAX_LINES_PER_SHOT)
        .map((line) => ({
          speaker: canonical(line.speaker) ?? NARRATOR,
          text: line.text.trim(),
          delivery: line.delivery.trim(),
        }))
        .filter((line) => line.text);
      const onScreen = [
        ...shot.characters.map(canonical),
        ...lines.map((line) => (line.speaker === NARRATOR ? null : line.speaker)),
      ].filter((name): name is string => Boolean(name));
      const normalized = {
        lines,
        image: shot.image.trim(),
        action: shot.action.trim(),
        camera: shot.camera.trim(),
        characters: [...new Set(onScreen)],
        productVisible: product !== "ninguno" && shot.productVisible,
        seconds: shot.seconds,
      };
      return { ...normalized, seconds: shotSeconds(normalized) };
    }),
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
    shot.lines[0] && shot.lines[0].speaker !== NARRATOR
      ? `${shot.lines[0].speaker}'s expression and pose already show: ${shot.lines[0].delivery}. Mouth closed, about to speak.`
      : "",
    `Camera: ${shot.camera} (this is the first frame of the shot).`,
    "Every character keeps natural anatomy for its design: no extra arms, hands, heads or duplicated characters.",
    references.product
      ? "No on-screen text, captions, subtitles, signs or watermarks. The only text in the frame is the tub's own label."
      : "No on-screen text, captions, subtitles, signs, logos or watermarks.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** One spoken line for Grok: who says it, with which voice, how, and the exact words. */
function describeLine(plan: AnimatedPlan, line: AnimatedLine): string {
  const words = `"${toSpoken(line.text)}"`;
  if (line.speaker === NARRATOR) {
    return `An off-screen narrator (voice: ${plan.narratorVoice}) says, ${line.delivery}: ${words}. Nobody on screen moves their lips while the narrator speaks.`;
  }
  const voice = characterByName(plan, line.speaker)?.character.voice;
  return `${line.speaker}${voice ? ` (voice: ${voice})` : ""} says on screen, ${line.delivery}: ${words}. ${line.speaker}'s lips move in sync with every word, and the face and body act the line.`;
}

/**
 * The Grok prompt of a shot: the motion, the camera and the dialogue the clip
 * speaks itself, with each speaker's fixed voice and the line's delivery.
 * Never text, never music.
 */
export function buildShotClipPrompt(plan: AnimatedPlan, shot: AnimatedShot, seconds: number): string {
  const dialogue = shot.lines.length
    ? [
        "Dialogue, all in natural Mexican Spanish with a Mexican accent, in this order:",
        ...shot.lines.map((line, index) => `${index + 1}. ${describeLine(plan, line)}`),
        "Say exactly these words, nothing more: no extra words, no other voices. Start speaking within the first half second, leave short natural pauses between lines and between beats, and finish before the clip ends. Characters who are not speaking stay silent and react with their faces.",
      ].join("\n")
    : "Nobody speaks in this shot: no voices, no dialogue, no narration.";
  return [
    CLIP_NO_TEXT_RULE,
    "",
    `Stylised 3D animated feature-film shot, exactly ${seconds} seconds, vertical 9:16. One single continuous shot with no cuts. Keep the exact look of the characters, the scene, the colors and the lighting of the first frame.`,
    `Action, in this order: ${shot.action}`,
    `Camera: ${shot.camera}`,
    "",
    dialogue,
    "",
    shot.productVisible
      ? "The supplement tub keeps its exact shape and label from the first frame: it never morphs, never gets a face, never talks, never multiplies."
      : "",
    "No new characters or objects appear. Every character keeps its design and natural anatomy: no extra arms, hands or heads.",
    "Sound: the dialogue above plus ambient sound and sound effects for the action. No music, no singing.",
    "",
    CLIP_NO_TEXT_RULE,
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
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

/** The Grok clip of a shot, speaking its own lines. */
async function generateShotClip(projectId: string, plan: AnimatedPlan, index: number) {
  const where = { projectId_sceneIndex: { projectId, sceneIndex: index } };
  await prisma.videoClip.upsert({
    where,
    create: { projectId, sceneIndex: index, status: "GENERATING" },
    update: { status: "GENERATING", error: null },
  });
  try {
    const shot = plan.shots[index];
    const seconds = shotSeconds(shot);
    const prompt = buildShotClipPrompt(plan, shot, seconds);
    await prisma.videoClip.update({ where, data: { prompt, seconds } });

    const frame = await prisma.videoFrame.findUnique({ where: frameKey(projectId, index, SHOT_POSITION) });
    if (frame?.status !== "READY" || !frame.data) throw new Error(`Falta la imagen de la toma ${index + 1}`);
    const video = await generateClipVideo({
      prompt,
      frame: frame.data,
      frameMimeType: frame.mimeType ?? "image/webp",
      duration: seconds,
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
    omit: { narrationAudio: true },
    include: { frames: { select: { sceneIndex: true, position: true, status: true } }, clips: { select: { sceneIndex: true, status: true } } },
  });
  if (project.mode !== "animado" || !project.directScript) throw new Error("No es un video animado");
  await prisma.videoProject.update({ where: { id: projectId }, data: { error: null } });
  try {
    let plan = project.directPlan as AnimatedPlan | null;
    // Plans from before the dialogue (narration only) are planned again.
    if (!plan?.shots?.length || !plan.shots.every((shot) => Array.isArray(shot.lines))) {
      if (plan?.shots?.length) await resetAnimatedVideo(projectId, { kind: "plan" });
      plan = await planAnimatedVideo({
        script: project.directScript,
        product: project.product,
        model: project.model ?? undefined,
      });
      await prisma.videoProject.update({
        where: { id: projectId },
        data: { directPlan: plan as unknown as Prisma.InputJsonValue },
      });
      project.frames = [];
      project.clips = [];
      project.imageApprovedAt = null;
      project.storyboardApprovedAt = null;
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

    // 3. The clip of every shot, with its voices.
    const readyClips = new Set(project.clips.filter((clip) => clip.status === "READY").map((clip) => clip.sceneIndex));
    const missingClips = current.shots.map((_, index) => index).filter((index) => !readyClips.has(index));
    await inBatches(missingClips, CONCURRENCY, async (index) => {
      await generateShotClip(projectId, current, index);
    });
    const clips = await prisma.videoClip.findMany({ where: { projectId }, select: { sceneIndex: true, status: true, error: true } });
    const failedClip = clips.find((clip) => clip.status !== "READY");
    if (failedClip) throw new Error(`Falló el clip de la toma ${failedClip.sceneIndex + 1}: ${failedClip.error ?? ""}`);
    // The length comes from the dialogue, not from the form.
    await prisma.videoProject.update({
      where: { id: projectId },
      data: { durationSeconds: current.shots.reduce((sum, shot) => sum + shotSeconds(shot), 0) },
    });

    // 4. Final video.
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
  | { kind: "clip"; index: number };

async function dropRender(projectId: string) {
  const render = await prisma.videoRender.findUnique({ where: { projectId } });
  if (render?.videoUrl) await del(render.videoUrl).catch(() => {});
  await prisma.videoRender.deleteMany({ where: { projectId } });
}

/**
 * Marks what has to be redone before a rerun. A new character design redoes
 * every shot image (they were drawn from it) and asks for both approvals
 * again; a new shot image redoes that shot's clip; a new clip keeps
 * everything else.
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
        durationSeconds: null,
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
