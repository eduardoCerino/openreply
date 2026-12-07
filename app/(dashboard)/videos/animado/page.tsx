"use client";

/**
 * Videos — animated video. Write a story or script, pick the product and the
 * length; the worker plans a 3D animated short (characters, shots,
 * narrator), and this panel approves the characters and the storyboard
 * before the clips are made. Store-specific Spanish copy.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

const inputClass =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none";
const primaryButton =
  "rounded-lg bg-accent px-5 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50";

const PRODUCTS = [
  { id: "creatina", label: "Creatina" },
  { id: "inositol", label: "Inositol" },
  { id: "ninguno", label: "Ningún producto" },
] as const;

const DURATION = { min: 15, max: 60, default: 30 };

const EXAMPLE =
  "La Fatiga es un monstruito gris y pesado que se le sube a la espalda a Sofi cada vez que entra al gym; no la deja terminar ni una serie. Un día Sofi encuentra su bote de creatina Peach Perfect, se toma su scoop y en la siguiente serie la Fatiga sale volando. Termina con Sofi sonriendo y el bote en primer plano.\n\nNarrador: “¿Sientes que algo te jala para abajo en cada serie?”";

interface AnimatedRow {
  id: string;
  idea: string;
  product: string;
  durationSeconds: number | null;
  error: string | null;
  createdAt: string;
  imageApprovedAt: string | null;
  storyboardApprovedAt: string | null;
  frames: Array<{ position: string; status: string }>;
  render: { status: string } | null;
  publications: Array<{ platform: string; status: string }>;
}

function rowStatus(row: AnimatedRow): { label: string; tone: string } {
  if (row.publications.some((item) => item.status === "PUBLISHED")) return { label: "Publicado", tone: "text-success" };
  if (row.error) return { label: "Falló (reintentar)", tone: "text-error" };
  if (row.render?.status === "READY") return { label: "Video listo", tone: "text-accent" };
  const ready = (position: string) => {
    const frames = row.frames.filter((frame) => frame.position === position);
    return frames.length > 0 && frames.every((frame) => frame.status === "READY");
  };
  if (!row.imageApprovedAt && ready("personaje")) return { label: "Aprobar personajes", tone: "text-accent" };
  if (row.imageApprovedAt && !row.storyboardApprovedAt && ready("inicio")) return { label: "Aprobar tomas", tone: "text-accent" };
  return { label: "Generando…", tone: "text-muted" };
}

export default function AnimatedVideoPage() {
  const router = useRouter();
  const [script, setScript] = useState("");
  const [duration, setDuration] = useState(DURATION.default);
  const [product, setProduct] = useState<(typeof PRODUCTS)[number]["id"]>("creatina");
  const [subtitles, setSubtitles] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<AnimatedRow[]>([]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const response = await fetch("/api/videos/animated");
      const payload = await response.json();
      if (active && payload.success) setRows(payload.data);
    })();
    return () => {
      active = false;
    };
  }, []);

  const shots = `${Math.max(4, Math.round(duration / 4.5))} a ${Math.max(5, Math.round(duration / 2.5))}`;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    const response = await fetch("/api/videos/animated", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ script, durationSeconds: duration, product, subtitles }),
    });
    const payload = await response.json().catch(() => ({ success: false, error: "No se pudo crear el video" }));
    setSubmitting(false);
    if (!payload.success) {
      setError(payload.error);
      return;
    }
    router.push(`/videos/animado/${payload.data.id}`);
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="space-y-1">
        <Link href="/videos" className="text-sm text-muted hover:text-foreground">
          ← Videos
        </Link>
        <h1 className="text-xl font-semibold text-foreground">Video animado</h1>
        <p className="max-w-3xl text-sm text-muted">
          Una mini historia animada en 3D tipo película: un villano con cara para el problema, tomas cortas con cambios de
          cámara, el bote real como héroe y un narrador. Primero apruebas los personajes, luego las tomas, y después se
          generan los clips y el video final.
        </p>
      </div>

      <form onSubmit={submit} className="panel space-y-5 rounded p-4 sm:p-6">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium text-foreground">Guion o historia</span>
          <span className="block text-xs text-muted">
            Cuenta la historia: quién tiene el problema, cómo se ve el villano, cómo llega el producto y cómo termina. Las líneas
            entre comillas las dice el narrador tal cual; si no hay, la IA escribe la narración.
          </span>
          <textarea
            value={script}
            onChange={(event) => setScript(event.target.value)}
            rows={12}
            className={`${inputClass} text-sm`}
            placeholder={EXAMPLE}
            required
          />
        </label>

        <div className="grid gap-5 sm:grid-cols-2">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">Duración (segundos)</span>
            <input
              type="number"
              min={DURATION.min}
              max={DURATION.max}
              value={duration}
              onChange={(event) => setDuration(Number(event.target.value) || DURATION.default)}
              className={inputClass}
            />
            <span className="block text-xs text-muted">
              Entre {shots} tomas de 2 a 6 s. Puede alargarse un poco si la narración lo necesita.
            </span>
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">Producto</span>
            <select value={product} onChange={(event) => setProduct(event.target.value as typeof product)} className={inputClass}>
              {PRODUCTS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
            <span className="block text-xs text-muted">
              {product === "ninguno"
                ? "No sale ningún bote."
                : "El bote sale tal cual, con la foto y el texto exacto de su etiqueta."}{" "}
              <Link href="/videos/referencias" className="text-accent hover:underline">
                Fotos de referencia
              </Link>
            </span>
          </label>
        </div>

        <label className="flex items-start gap-2 text-sm text-foreground">
          <input type="checkbox" checked={subtitles} onChange={(event) => setSubtitles(event.target.checked)} className="mt-1" />
          <span>
            Subtítulos
            <span className="block text-xs text-muted">Se ponen en edición a partir de la voz del narrador. La IA de video nunca escribe texto.</span>
          </span>
        </label>

        <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
          <button type="submit" disabled={submitting} className={primaryButton}>
            {submitting ? "Enviando…" : "Crear personajes"}
          </button>
          <span className="text-xs text-muted">720p · vertical 9:16 · narrador con voz en español de México. Tarda varios minutos.</span>
        </div>
        {error && <p className="text-sm text-error">{error}</p>}
      </form>

      <section className="panel rounded p-4 sm:p-6">
        <h2 className="text-base font-semibold text-foreground">Videos animados</h2>
        {rows.length === 0 ? (
          <p className="py-5 text-center text-sm text-muted">Aún no hay videos animados.</p>
        ) : (
          <ul className="mt-3 divide-y divide-border">
            {rows.map((row) => {
              const status = rowStatus(row);
              return (
                <li key={row.id}>
                  <Link href={`/videos/animado/${row.id}`} className="flex flex-wrap items-center justify-between gap-2 py-3 hover:opacity-80">
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground">{row.idea}</span>
                    <span className="text-xs text-muted">
                      {row.durationSeconds ?? "?"} s · {PRODUCTS.find((item) => item.id === row.product)?.label ?? row.product} ·{" "}
                      {new Date(row.createdAt).toLocaleDateString("es-MX")}
                    </span>
                    <span className={`text-xs font-medium ${status.tone}`}>{status.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
