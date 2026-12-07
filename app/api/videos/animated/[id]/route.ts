import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { requireBlogAdmin } from "@/lib/blog/access";
import { type AnimatedPlan, CHARACTER_POSITION, SHOT_POSITION, resetAnimatedVideo } from "@/lib/video/animated";
import { enqueueAnimatedJob } from "@/lib/video/jobs";

export const runtime = "nodejs";

type RouteProps = { params: Promise<{ id: string }> };

const index = z.number().int().min(0);
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("retry") }),
  z.object({ action: z.literal("approve-characters") }),
  z.object({ action: z.literal("approve-storyboard") }),
  z.object({ action: z.literal("regenerate-character"), index }),
  z.object({ action: z.literal("regenerate-shot-image"), index }),
  z.object({ action: z.literal("regenerate-clip"), index }),
  z.object({ action: z.literal("regenerate-narration") }),
  z.object({ action: z.literal("replan") }),
]);

/**
 * Moves an animated video along: approve the characters, then the
 * storyboard; redo one character (and every shot image), one shot image
 * (and its clip), one clip or the narration; "replan" starts over from the
 * script.
 */
export async function POST(request: NextRequest, ctx: RouteProps) {
  const { error } = await requireBlogAdmin();
  if (error) return error;
  const { id } = await ctx.params;
  const parsed = actionSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ success: false, error: "Acción inválida" }, { status: 400 });

  const project = await prisma.videoProject.findUnique({
    where: { id },
    include: {
      frames: { select: { sceneIndex: true, position: true, status: true } },
      clips: { select: { status: true } },
      render: { select: { status: true } },
      publications: { select: { status: true } },
    },
  });
  if (!project || project.mode !== "animado") {
    return NextResponse.json({ success: false, error: "Not found" }, { status: 404 });
  }
  const busy =
    [...project.frames, ...project.clips].some((row) => row.status === "PENDING" || row.status === "GENERATING") ||
    project.render?.status === "PENDING" ||
    project.render?.status === "RENDERING";
  if (busy) return NextResponse.json({ success: false, error: "Se está generando; espera a que termine" }, { status: 409 });
  if (parsed.data.action !== "retry" && project.publications.some((row) => row.status !== "FAILED")) {
    return NextResponse.json({ success: false, error: "Este video ya se publicó o se está publicando" }, { status: 409 });
  }

  const plan = project.directPlan as AnimatedPlan | null;
  const allReady = (position: string, count: number) =>
    count > 0 &&
    Array.from({ length: count }, (_, sceneIndex) => sceneIndex).every((sceneIndex) =>
      project.frames.some((row) => row.position === position && row.sceneIndex === sceneIndex && row.status === "READY")
    );
  const action = parsed.data;

  if (action.action === "approve-characters") {
    if (project.imageApprovedAt) return NextResponse.json({ success: false, error: "Los personajes ya están aprobados" }, { status: 409 });
    if (!allReady(CHARACTER_POSITION, plan?.characters?.length ?? 0)) {
      return NextResponse.json({ success: false, error: "Los personajes aún no están listos" }, { status: 409 });
    }
    await prisma.videoProject.update({ where: { id }, data: { imageApprovedAt: new Date() } });
  }
  if (action.action === "approve-storyboard") {
    if (!project.imageApprovedAt) return NextResponse.json({ success: false, error: "Primero aprueba los personajes" }, { status: 409 });
    if (project.storyboardApprovedAt) return NextResponse.json({ success: false, error: "Las tomas ya están aprobadas" }, { status: 409 });
    if (!allReady(SHOT_POSITION, plan?.shots?.length ?? 0)) {
      return NextResponse.json({ success: false, error: "Las imágenes de las tomas aún no están listas" }, { status: 409 });
    }
    await prisma.videoProject.update({ where: { id }, data: { storyboardApprovedAt: new Date() } });
  }
  if ("index" in action) {
    const count = action.action === "regenerate-character" ? (plan?.characters?.length ?? 0) : (plan?.shots?.length ?? 0);
    if (action.index >= count) return NextResponse.json({ success: false, error: "No existe" }, { status: 400 });
  }
  if (action.action === "regenerate-character") await resetAnimatedVideo(id, { kind: "character", index: action.index });
  if (action.action === "regenerate-shot-image") await resetAnimatedVideo(id, { kind: "shot-image", index: action.index });
  if (action.action === "regenerate-clip") await resetAnimatedVideo(id, { kind: "clip", index: action.index });
  if (action.action === "regenerate-narration") {
    if (!project.storyboardApprovedAt) {
      return NextResponse.json({ success: false, error: "La narración se graba después de aprobar las tomas" }, { status: 409 });
    }
    await resetAnimatedVideo(id, { kind: "narration" });
  }
  if (action.action === "replan") await resetAnimatedVideo(id, { kind: "plan" });
  await prisma.videoProject.update({ where: { id }, data: { error: null } });
  await enqueueAnimatedJob(id);
  return NextResponse.json({ success: true });
}
