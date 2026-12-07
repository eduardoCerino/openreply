import { getBlogConfig } from "@/lib/blog/config";
import { HttpError, parseRetryAfter, withRetry } from "@/lib/blog/retry";

const OPENAI_BASE = "https://api.openai.com/v1";

function apiKey(): string {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY environment variable is required");
  return key;
}

async function openaiPost<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  const response = await fetch(`${OPENAI_BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey()}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new HttpError(
      `OpenAI ${path} ${response.status}: ${data?.error?.message ?? response.statusText}`,
      response.status,
      parseRetryAfter(response.headers.get("retry-after"))
    );
  }
  return data as T;
}

interface ResponsesOutput {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: Array<{
    type: string;
    content?: Array<{ type: string; text?: string; refusal?: string }>;
  }>;
}

/**
 * One Responses API call with Structured Outputs: the model must return JSON
 * matching `schema`, which is parsed and returned.
 */
export async function generateStructured<T>({
  name,
  schema,
  instructions,
  input,
  model,
}: {
  name: string;
  schema: Record<string, unknown>;
  instructions: string;
  input: string;
  /** Overrides OPENAI_MODEL for this call (the Videos form picks it per project). */
  model?: string;
}): Promise<{ value: T; model: string }> {
  const textModel = model || getBlogConfig().textModel;
  const data = await withRetry(
    `OpenAI ${name}`,
    () =>
      openaiPost<ResponsesOutput>(
        "/responses",
        {
          model: textModel,
          instructions,
          input,
          reasoning: { effort: "low" },
          max_output_tokens: 16000,
          text: { format: { type: "json_schema", name, schema, strict: true } },
        },
        240_000
      ),
    { attempts: 3, baseDelayMs: 5000 }
  );

  const parts = (data.output ?? [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? []);
  const refusal = parts.find((part) => part.type === "refusal");
  if (refusal) throw new Error(`OpenAI refused: ${refusal.refusal}`);
  const text = parts.find((part) => part.type === "output_text")?.text;
  if (!text) {
    throw new Error(
      `OpenAI returned no text (status ${data.status}${
        data.incomplete_details?.reason ? `: ${data.incomplete_details.reason}` : ""
      })`
    );
  }
  return { value: JSON.parse(text) as T, model: textModel };
}

/**
 * Image edit with reference images (Images API, JSON body): the references
 * keep a person and a product consistent across frames. Returns WebP.
 */
export async function generateWithReferences({
  prompt,
  references,
  size,
  model,
}: {
  prompt: string;
  references: Array<{ data: Buffer | Uint8Array; mimeType: string }>;
  size: string;
  /** Overrides OPENAI_IMAGE_MODEL (video frames use their own model). */
  model?: string;
}): Promise<{ data: Buffer; mimeType: string }> {
  const imageModel = model || getBlogConfig().imageModel;
  const result = await withRetry(
    "OpenAI image edit",
    () =>
      openaiPost<{ data?: Array<{ b64_json?: string }> }>(
        "/images/edits",
        {
          model: imageModel,
          prompt,
          images: references.map((reference) => ({
            image_url: `data:${reference.mimeType};base64,${Buffer.from(reference.data).toString("base64")}`,
          })),
          size,
          quality: "medium",
          output_format: "webp",
          output_compression: 85,
          n: 1,
        },
        240_000
      ),
    { attempts: 3, baseDelayMs: 5000 }
  );
  const b64 = result.data?.[0]?.b64_json;
  if (!b64) throw new Error("OpenAI image edit response had no image data");
  return { data: Buffer.from(b64, "base64"), mimeType: "image/webp" };
}

/** Text-to-image at a given size (no reference photos). */
export async function generateImage({
  prompt,
  size,
  model,
}: {
  prompt: string;
  size: string;
  model?: string;
}): Promise<{ data: Buffer; mimeType: string }> {
  const imageModel = model || getBlogConfig().imageModel;
  const result = await withRetry(
    "OpenAI image",
    () =>
      openaiPost<{ data?: Array<{ b64_json?: string }> }>(
        "/images/generations",
        { model: imageModel, prompt, size, quality: "medium", output_format: "webp", output_compression: 85, n: 1 },
        240_000
      ),
    { attempts: 3, baseDelayMs: 5000 }
  );
  const b64 = result.data?.[0]?.b64_json;
  if (!b64) throw new Error("OpenAI image response had no image data");
  return { data: Buffer.from(b64, "base64"), mimeType: "image/webp" };
}

// Covers are 16:9. The image model needs sides divisible by 16, so it renders
// 1536x864 and sharp scales it down to a light 1200x675 WebP.
const GENERATE_SIZE = "1536x864";
export const COVER_WIDTH = 1200;
export const COVER_HEIGHT = 675;

export async function generateCoverImage(
  prompt: string
): Promise<{ data: Buffer; mimeType: string }> {
  const { imageModel } = getBlogConfig();
  const result = await withRetry(
    "OpenAI image",
    () =>
      openaiPost<{ data?: Array<{ b64_json?: string }> }>(
        "/images/generations",
        {
          model: imageModel,
          prompt,
          size: GENERATE_SIZE,
          quality: "medium",
          output_format: "webp",
          output_compression: 85,
          n: 1,
        },
        180_000
      ),
    { attempts: 3, baseDelayMs: 5000 }
  );
  const b64 = result.data?.[0]?.b64_json;
  if (!b64) throw new Error("OpenAI image response had no image data");

  // Loaded lazily so a missing native binary only disables covers, never the
  // worker process that imports this module.
  const { default: sharp } = await import("sharp");
  const data = await sharp(Buffer.from(b64, "base64"))
    .resize(COVER_WIDTH, COVER_HEIGHT, { fit: "cover", position: "attention" })
    .webp({ quality: 78, effort: 5 })
    .toBuffer();
  return { data, mimeType: "image/webp" };
}

export interface TranscribedWord {
  word: string;
  start: number;
  end: number;
}

/**
 * Speech-to-text with per-word timings, for burned-in subtitles. Only
 * whisper-1 returns word timestamps (OpenAI keeps it until 2027-02-26).
 */
export async function transcribeWords({
  audio,
  filename,
  mimeType,
  language,
  prompt,
}: {
  audio: Uint8Array;
  filename: string;
  mimeType: string;
  language?: string;
  /** Expected wording (the script), so names and brands come out right. */
  prompt?: string;
}): Promise<TranscribedWord[]> {
  const result = await withRetry(
    "OpenAI transcription",
    async () => {
      const form = new FormData();
      form.append("file", new Blob([Buffer.from(audio)], { type: mimeType }), filename);
      form.append("model", "whisper-1");
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "word");
      if (language) form.append("language", language);
      if (prompt) form.append("prompt", prompt);
      const response = await fetch(`${OPENAI_BASE}/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey()}` },
        body: form,
        signal: AbortSignal.timeout(180_000),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new HttpError(
          `OpenAI /audio/transcriptions ${response.status}: ${data?.error?.message ?? response.statusText}`,
          response.status,
          parseRetryAfter(response.headers.get("retry-after"))
        );
      }
      return data as { words?: TranscribedWord[] };
    },
    { attempts: 3, baseDelayMs: 3000 }
  );
  return (result.words ?? []).filter((word) => word.word.trim() && word.end > word.start);
}

/**
 * Text-to-speech (gpt-4o-mini-tts): one narrator voice for animated videos,
 * the same voice and delivery on every shot. Returns MP3.
 */
export async function synthesizeSpeech({
  text,
  voice,
  instructions,
}: {
  text: string;
  voice: string;
  /** How to speak: accent, tone, pace (not supported by tts-1). */
  instructions?: string;
}): Promise<Uint8Array> {
  return withRetry(
    "OpenAI speech",
    async () => {
      const response = await fetch(`${OPENAI_BASE}/audio/speech`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey()}` },
        body: JSON.stringify({ model: "gpt-4o-mini-tts", voice, input: text, instructions, response_format: "mp3" }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new HttpError(
          `OpenAI /audio/speech ${response.status}: ${data?.error?.message ?? response.statusText}`,
          response.status,
          parseRetryAfter(response.headers.get("retry-after"))
        );
      }
      return new Uint8Array(await response.arrayBuffer());
    },
    { attempts: 3, baseDelayMs: 3000 }
  );
}
