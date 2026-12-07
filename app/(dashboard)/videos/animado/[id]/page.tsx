"use client";

/**
 * Videos — one animated video: the characters (approve them), the storyboard
 * (one image per shot, approve it), then each shot's clip and narration and
 * the final video with its publication. The worker stops at both approvals;
 * otherwise it runs by itself and this page follows it.
 */

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { PublishPanel, type PublishProject } from "@/components/video-publish-panel";

type RowStatus = "PENDING" | "GENERATING" | "READY" | "FAILED";

interface Plan {
  title: string;
  voice: string;
  characters: Array<{ name: string; role: string; look: string }>;
  shots: Array<{
    narration: string;
    image: string;
    action: string;
    camera: string;
    characters: string[];
    productVisible: boolean;
    seconds: number;
  }>;
  narration?: { duration: number; seconds: number[] };
  caption?: string;
  hashtags?: string[];
}

interface AnimatedProject extends PublishProject {
  mode: string;
  product: string;
  subtitles: boolean;
  durationSeconds: number | null;
  directScript: string | null;
  directPlan: Plan | null;
  error: string | null;
  imageApprovedAt: string | null;
  storyboardApprovedAt: string | null;
  updatedAt: string;
  frames?: Array<{ id: string; sceneIndex: number; position: string; status: RowStatus; error: string | null; updatedAt: string }>;
  clips?: Array<{ id: string; sceneIndex: number; status: RowStatus; seconds: number | null; error: string | null; updatedAt: string }>;
}

const primaryButton =
  "rounded-lg bg-accent px-5 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50";
const linkButton = "text-xs text-accent hover:underline disabled:opacity-50";

const PRODUCT_LABEL: Record<string, string> = { ninguno: "Ningún producto", creatina: "Creatina", inositol: "Inositol" };

function StatusBox({ status, error, waiting }: { status?: RowStatus; error?: string | null; waiting: string }) {
  return (
    <div className="flex aspect-[9/16] w-full items-center justify-center rounded bg-background p-3 text-center text-xs text-muted">
      {status === "FAILED" ? error ?? "Falló" : status === "GENERATING" ? "Generando…" : waiting}
    </div>
  );
}

function framesAt(project: AnimatedProject, position: string) {
  return (project.frames ?? []).filter((frame) => frame.position === position);
}

function allReady(project: AnimatedProject, position: string, count: number): boolean {
  const frames = framesAt(project, position);
  return count > 0 && Array.from({ length: count }, (_, index) => index).every((index) => frames.find((frame) => frame.sceneIndex === index)?.status === "READY");
}

/** Where the pipeline waits for the reviewer, if anywhere. */
function waitingOn(project: AnimatedProject): "personajes" | "tomas" | null {
  const plan = project.directPlan;
  if (!plan || project.error) return null;
  if (!project.imageApprovedAt) return allReady(project, "personaje", plan.characters.length) ? "personajes" : null;
  if (!project.storyboardApprovedAt) return allReady(project, "inicio", plan.shots.length) ? "tomas" : null;
  return null;
}

export default function AnimatedVideoReviewPage() {
  const params = useParams<{ id: string }>();
  const [project, setProject] = useState<AnimatedProject | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [showScript, setShowScript] = useState(false);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      const response = await fetch(`/api/videos/${params.id}`);
      const payload = await response.json();
      if (!active) return;
      if (!payload.success || payload.data.mode !== "animado") {
        setNotFound(true);
        return;
      }
      const data: AnimatedProject = payload.data;
      setProject(data);
      const publishing = (data.publications ?? []).some((row) => row.status === "PENDING" || row.status === "PUBLISHING");
      const running = !data.error && data.render?.status !== "READY" && !waitingOn(data);
      if (running || publishing) timer = setTimeout(() => void poll(), 4000);
    }
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [params.id, refreshKey]);

  async function act(path: string, init: RequestInit, onSuccess?: () => void) {
    setBusy(true);
    setActionError(null);
    const response = await fetch(path, init);
    const payload = await response.json().catch(() => ({ success: false, error: "Error de red" }));
    setBusy(false);
    if (!payload.success) {
      setActionError(payload.error);
      return;
    }
    onSuccess?.();
    setRefreshKey((key) => key + 1);
  }

  function rerun(body: Record<string, unknown>, question?: string) {
    if (question && !window.confirm(question)) return;
    void act(`/api/videos/animated/${params.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  if (notFound) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <p className="text-sm text-muted">No se encontró este video.</p>
        <Link href="/videos/animado" className="text-sm text-accent">← Videos animados</Link>
      </div>
    );
  }
  if (!project) return <div className="panel mx-auto h-64 max-w-5xl rounded p-8" />;

  const plan = project.directPlan;
  const characters = plan?.characters ?? [];
  const shots = plan?.shots ?? [];
  const characterFrames = framesAt(project, "personaje");
  const shotFrames = framesAt(project, "inicio");
  const clips = project.clips ?? [];
  const clipsReady = clips.filter((clip) => clip.status === "READY").length;
  const shotImagesReady = shotFrames.filter((frame) => frame.status === "READY").length;
  const published = (project.publications ?? []).some((row) => row.status !== "FAILED");
  const waiting = waitingOn(project);
  const running = !project.error && project.render?.status !== "READY" && !waiting;
  const locked = busy || running || published;
  const timeline = plan?.narration?.seconds;
  const shotLength = (index: number) => timeline?.[index] ?? shots[index]?.seconds ?? 0;
  const totalSeconds = shots.reduce((total, _, index) => total + shotLength(index), 0);

  const step = project.error
    ? "Se detuvo. Revisa el error y reintenta."
    : !plan
      ? "Escribiendo la historia: personajes, tomas y narración…"
      : !project.imageApprovedAt
        ? waiting === "personajes"
          ? "Revisa los personajes. Rehaz el que no te guste y aprueba para crear las tomas."
          : "Diseñando los personajes…"
        : !project.storyboardApprovedAt
          ? waiting === "tomas"
            ? "Revisa las tomas. Rehaz la imagen que no te guste y aprueba para animar el video."
            : `Creando las imágenes de las tomas (${shotImagesReady}/${shots.length})…`
          : !plan.narration
            ? "Grabando la narración y acomodando los cortes de las tomas…"
            : clipsReady < shots.length
            ? `Animando las tomas y grabando la narración (${clipsReady}/${shots.length})…`
            : project.render?.status !== "READY"
              ? "Editando: cortes, narración" + (project.subtitles ? " y subtítulos…" : "…")
              : "Video listo.";

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="space-y-1">
        <Link href="/videos/animado" className="text-sm text-muted hover:text-foreground">
          ← Videos animados
        </Link>
        <h1 className="text-xl font-semibold text-foreground">{plan?.title || "Video animado"}</h1>
        <p className="text-sm text-muted">
          {plan?.narration ? `${Math.round(totalSeconds)} s` : "Duración según el guion"} · {PRODUCT_LABEL[project.product] ?? project.product} · 3D animado · narrador
          {plan ? ` (voz ${plan.voice})` : ""}
          {project.subtitles ? " · con subtítulos" : ""}
        </p>
      </div>

      <div
        className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm text-foreground ${
          project.error ? "border-error/30 bg-error/10" : running || waiting ? "border-accent/30 bg-accent/10" : "border-success/30 bg-success/10"
        }`}
      >
        <span>{step}</span>
        {project.error && (
          <button type="button" onClick={() => rerun({ action: "retry" })} disabled={busy} className={primaryButton}>
            Reintentar
          </button>
        )}
        {waiting === "personajes" && (
          <button type="button" onClick={() => rerun({ action: "approve-characters" })} disabled={busy} className={primaryButton}>
            Aprobar personajes
          </button>
        )}
        {waiting === "tomas" && (
          <button type="button" onClick={() => rerun({ action: "approve-storyboard" })} disabled={busy} className={primaryButton}>
            Aprobar y animar
          </button>
        )}
      </div>
      {(project.error || actionError) && (
        <p className="rounded-lg border border-error/30 bg-error/10 p-3 text-sm text-foreground">{actionError ?? project.error}</p>
      )}

      <section className="panel space-y-3 rounded-lg p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-foreground">Guion</h2>
          <div className="flex gap-3">
            <button type="button" onClick={() => setShowScript((value) => !value)} className="text-xs text-muted hover:text-foreground">
              {showScript ? "Ocultar" : "Ver texto"}
            </button>
            {plan && (
              <button
                type="button"
                onClick={() => rerun({ action: "replan" }, "¿Escribir la historia otra vez? Se rehacen los personajes, las tomas y los clips.")}
                disabled={locked}
                className={linkButton}
              >
                Rehacer historia
              </button>
            )}
          </div>
        </div>
        {showScript && (
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-background p-3 text-xs text-foreground">{project.directScript}</pre>
        )}
        {plan && (
          <p className="text-xs text-muted">
            {shots.length} tomas · unos {Math.round(totalSeconds)} s. Narración: “{shots.map((shot) => shot.narration).filter(Boolean).join(" ")}”
          </p>
        )}
      </section>

      <section className="panel space-y-3 rounded-lg p-4">
        <h2 className="text-base font-semibold text-foreground">Personajes</h2>
        {characters.length === 0 ? (
          <p className="text-sm text-muted">Aparecen cuando la historia esté lista.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {characters.map((character, index) => {
              const frame = characterFrames.find((row) => row.sceneIndex === index);
              return (
                <div key={index} className="space-y-2">
                  <p className="text-xs font-semibold uppercase text-muted">
                    {character.name} · {character.role}
                  </p>
                  <div className="max-w-[220px]">
                    {frame?.status === "READY" ? (
                      // eslint-disable-next-line @next/next/no-img-element -- private image served by the API
                      <img
                        src={`/api/videos/frames/${frame.id}?v=${encodeURIComponent(frame.updatedAt)}`}
                        alt={character.name}
                        className="aspect-[9/16] w-full rounded object-cover"
                      />
                    ) : (
                      <StatusBox status={frame?.status} error={frame?.error} waiting="En cola" />
                    )}
                  </div>
                  {frame && (frame.status === "READY" || frame.status === "FAILED") && (
                    <button
                      type="button"
                      onClick={() =>
                        rerun(
                          { action: "regenerate-character", index },
                          project.imageApprovedAt
                            ? `¿Rehacer a ${character.name}? Se rehacen todas las tomas y hay que aprobar otra vez.`
                            : undefined
                        )
                      }
                      disabled={locked}
                      className={linkButton}
                    >
                      Rehacer personaje
                    </button>
                  )}
                  <details className="text-xs text-muted">
                    <summary className="cursor-pointer">Diseño</summary>
                    <p className="mt-1 whitespace-pre-line">{character.look}</p>
                  </details>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {project.storyboardApprovedAt && (
        <section className="panel space-y-3 rounded-lg p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-foreground">Narración</h2>
            {plan?.narration && (
              <button
                type="button"
                onClick={() =>
                  rerun(
                    { action: "regenerate-narration" },
                    "¿Grabar la narración otra vez? Los clips se conservan; los cortes se acomodan a la nueva voz."
                  )
                }
                disabled={locked}
                className={linkButton}
              >
                Rehacer narración
              </button>
            )}
          </div>
          {plan?.narration ? (
            plan.narration.duration > 0 && shots.some((shot) => shot.narration) ? (
              <>
                <audio
                  key={project.updatedAt}
                  src={`/api/videos/animated/${project.id}/narration?v=${encodeURIComponent(project.updatedAt)}`}
                  controls
                  preload="none"
                  className="w-full max-w-md"
                />
                <p className="text-xs text-muted">
                  Una sola voz de corrido ({plan.narration.duration.toFixed(1)} s). Cada toma corta donde empieza su frase, así que
                  la voz nunca se detiene.
                </p>
              </>
            ) : (
              <p className="text-sm text-muted">Este video no tiene narración.</p>
            )
          ) : (
            <p className="text-sm text-muted">Se graba al aprobar las tomas.</p>
          )}
        </section>
      )}

      {project.imageApprovedAt && (
        <section className="panel space-y-3 rounded-lg p-4">
          <h2 className="text-base font-semibold text-foreground">
            Tomas ({project.storyboardApprovedAt ? `${clipsReady}/${shots.length} animadas` : `${shotImagesReady}/${shots.length} imágenes`})
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {shots.map((shot, index) => {
              const frame = shotFrames.find((row) => row.sceneIndex === index);
              const clip = clips.find((row) => row.sceneIndex === index);
              return (
                <div key={index} className="space-y-2">
                  <p className="text-xs font-semibold uppercase text-muted">
                    Toma {index + 1} · {Number(shotLength(index).toFixed(1))} s
                  </p>
                  {clip?.status === "READY" ? (
                    <video
                      src={`/api/videos/clips/${clip.id}?v=${encodeURIComponent(clip.updatedAt)}`}
                      controls
                      playsInline
                      preload="metadata"
                      className="aspect-[9/16] w-full rounded bg-black"
                    />
                  ) : frame?.status === "READY" ? (
                    <div className="relative">
                      {/* eslint-disable-next-line @next/next/no-img-element -- private image served by the API */}
                      <img
                        src={`/api/videos/frames/${frame.id}?v=${encodeURIComponent(frame.updatedAt)}`}
                        alt={`Toma ${index + 1}`}
                        className="aspect-[9/16] w-full rounded object-cover"
                      />
                      {clip && (
                        <span className="absolute inset-x-2 bottom-2 rounded bg-black/70 p-1 text-center text-[11px] text-white">
                          {clip.status === "FAILED" ? clip.error ?? "El clip falló" : "Animando…"}
                        </span>
                      )}
                    </div>
                  ) : (
                    <StatusBox status={frame?.status} error={frame?.error} waiting="En cola" />
                  )}
                  {shot.narration && <p className="text-xs text-foreground">“{shot.narration}”</p>}
                  <p className="text-[11px] text-muted">{shot.camera}</p>
                  <div className="flex flex-wrap gap-3">
                    {frame && (frame.status === "READY" || frame.status === "FAILED") && (
                      <button
                        type="button"
                        onClick={() =>
                          rerun(
                            { action: "regenerate-shot-image", index },
                            clip ? `¿Rehacer la imagen de la toma ${index + 1}? También se rehace su clip.` : undefined
                          )
                        }
                        disabled={locked}
                        className={linkButton}
                      >
                        Rehacer imagen
                      </button>
                    )}
                    {clip && (clip.status === "READY" || clip.status === "FAILED") && (
                      <button
                        type="button"
                        onClick={() => rerun({ action: "regenerate-clip", index }, `¿Rehacer el clip de la toma ${index + 1}?`)}
                        disabled={locked}
                        className={linkButton}
                      >
                        Rehacer clip
                      </button>
                    )}
                  </div>
                  <details className="text-xs text-muted">
                    <summary className="cursor-pointer">Detalle</summary>
                    <p className="mt-1">{shot.image}</p>
                    <p className="mt-1">Acción: {shot.action}</p>
                  </details>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {project.render && (
        <PublishPanel
          key={(project.publications ?? []).map((row) => `${row.id}:${row.status}`).join("|") || "new"}
          project={{ ...project, script: plan?.caption ? { caption: plan.caption, hashtags: plan.hashtags } : null }}
          busy={busy}
          act={act}
          // Only "Volver a unir": the first edit runs by itself.
          allowRender={project.render.status === "READY" || project.render.status === "FAILED"}
        />
      )}
    </div>
  );
}
