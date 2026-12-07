import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { requireBlogAdmin } from "@/lib/blog/access";
import { DEFAULT_VIDEO_TEXT_MODEL } from "@/lib/video/constants";
import { ANIMATED_DURATION, ANIMATED_PRODUCTS, CHARACTER_POSITION, SHOT_POSITION } from "@/lib/video/animated";
import { enqueueAnimatedJob } from "@/lib/video/jobs";

export const runtime = "nodejs";

const createSchema = z.object({
  script: z.string().trim().min(20, "Escribe el guion o la historia").max(12000),
  durationSeconds: z.coerce
    .number()
    .int()
    .min(ANIMATED_DURATION.min, `Mínimo ${ANIMATED_DURATION.min} segundos`)
    .max(ANIMATED_DURATION.max, `Máximo ${ANIMATED_DURATION.max} segundos`)
    .default(ANIMATED_DURATION.default),
  product: z.enum(ANIMATED_PRODUCTS).default("creatina"),
  subtitles: z.boolean().default(true),
});

/** Animated videos, newest first. */
export async function GET() {
  const { error } = await requireBlogAdmin();
  if (error) return error;
  const projects = await prisma.videoProject.findMany({
    where: { mode: "animado", status: { not: "DISCARDED" } },
    orderBy: { createdAt: "desc" },
    take: 40,
    select: {
      id: true,
      idea: true,
      product: true,
      durationSeconds: true,
      error: true,
      createdAt: true,
      imageApprovedAt: true,
      storyboardApprovedAt: true,
      frames: { where: { position: { in: [CHARACTER_POSITION, SHOT_POSITION] } }, select: { position: true, status: true } },
      render: { select: { status: true } },
      publications: { select: { platform: true, status: true } },
    },
  });
  return NextResponse.json({ success: true, data: projects });
}

/** Creates an animated video and starts the pipeline: plan → characters (to approve). */
export async function POST(request: NextRequest) {
  const { context, error } = await requireBlogAdmin();
  if (error) return error;
  const parsed = createSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  }
  const missing = ["OPENAI_API_KEY", "AI_GATEWAY_API_KEY", "BLOB_READ_WRITE_TOKEN"].filter((name) => !process.env[name]);
  if (missing.length) {
    return NextResponse.json({ success: false, error: `Falta ${missing.join(", ")} (en Vercel y en el worker)` }, { status: 400 });
  }
  const { script, durationSeconds, product, subtitles } = parsed.data;
  if (product !== "ninguno") {
    const tub = await prisma.videoReference.findFirst({ where: { product, kind: "producto" }, select: { id: true } });
    if (!tub) {
      return NextResponse.json(
        { success: false, error: `Falta la foto del bote de ${product}: súbela en Fotos de referencia` },
        { status: 400 }
      );
    }
  }
  const firstLine = script.split("\n").find((line) => line.trim()) ?? script;
  const project = await prisma.videoProject.create({
    data: {
      mode: "animado",
      // The review/publish steps only need the project approved.
      status: "SCRIPT_APPROVED",
      approvedAt: new Date(),
      idea: firstLine.trim().slice(0, 200),
      product,
      channel: "organico",
      directScript: script,
      durationSeconds,
      subtitles,
      model: DEFAULT_VIDEO_TEXT_MODEL,
      createdById: context.userId,
    },
  });
  await enqueueAnimatedJob(project.id);
  return NextResponse.json({ success: true, data: { id: project.id } });
}
