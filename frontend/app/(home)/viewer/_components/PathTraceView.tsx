"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { getActiveRenderer } from "@/lib/viewer/active-renderer";
import { setActivePathTrace } from "@/lib/viewer/path-trace/active";
import { RENDER_RANGES } from "@/lib/viewer/path-trace/settings";
import { useRenderSettingsStore } from "@/lib/viewer/path-trace/settings-store";
import { usePathTraceStore } from "@/lib/viewer/path-trace/store";

/**
 * Render's canvas, over the model's and under every marker and label, while
 * Display → Render is on. It lets the pointer through, so the camera, picking
 * and the tools still work on the raster view underneath; the path tracer
 * shows a fast preview while the camera moves and refines once it stops.
 *
 * The tracer (`lib/viewer/path-trace/session.ts`, MuTracer) is imported here
 * only when switched on, so it costs the viewer nothing otherwise.
 */
export function PathTraceView({ ready }: { ready: boolean }) {
  const t = useTranslations("viewer.displaySettings");
  const on = usePathTraceStore((s) => s.on);
  const transparent = useRenderSettingsStore((s) => s.settings.background === "transparent");
  const pickingFocus = useRenderSettingsStore((s) => s.pickingFocus);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // A new session when the viewer swaps its camera (perspective ↔ orthographic).
  const [generation, setGeneration] = useState(0);

  // The saved settings, after mount (never while rendering on the server).
  useEffect(() => useRenderSettingsStore.getState().load(), []);

  // Leaving the viewer turns Render off: it is never left running unseen.
  useEffect(() => () => {
    usePathTraceStore.getState().setOn(false);
    useRenderSettingsStore.getState().setPickingFocus(false);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!on || !ready || !canvas) return;
    const store = usePathTraceStore.getState();
    store.update({ status: "starting", samples: 0, error: null });
    let cancelled = false;
    let session: { dispose(): void; toPng(): Promise<Blob> } | null = null;

    import("@/lib/viewer/path-trace/session")
      .then(({ PathTraceSession }) => {
        if (cancelled) return null;
        return PathTraceSession.start({
          canvas,
          sources: () => getActiveRenderer()?.getPathTraceSources() ?? null,
          settings: () => {
            const { settings, hdri } = useRenderSettingsStore.getState();
            return { settings, hdri };
          },
          report: (patch) => {
            if (!cancelled) usePathTraceStore.getState().update(patch);
          },
          restart: () => {
            if (!cancelled) setGeneration((n) => n + 1);
          },
        });
      })
      .then((started) => {
        if (!started) return;
        if (cancelled) started.dispose();
        else {
          session = started;
          setActivePathTrace(started);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        usePathTraceStore.getState().update({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      });

    return () => {
      cancelled = true;
      setActivePathTrace(null);
      session?.dispose();
    };
  }, [on, ready, generation]);

  // "Pick focus": the next click on the model sets the focus distance, and
  // does nothing else — it is taken before selection sees it. Esc cancels.
  useEffect(() => {
    const target = canvasRef.current?.parentElement?.querySelector<HTMLCanvasElement>("[data-model-canvas]");
    if (!on || !pickingFocus || !target) return;
    const previousCursor = target.style.cursor;
    target.style.cursor = "crosshair";
    const settings = useRenderSettingsStore.getState();
    const stop = () => settings.setPickingFocus(false);
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      // Not the orbit controls' listener on the same canvas either.
      event.stopImmediatePropagation();
      event.preventDefault();
      const renderer = getActiveRenderer();
      const hit = renderer?.pickPoint(event.offsetX, event.offsetY, { corner: false, edgeMidpoint: false, edge: false });
      const camera = renderer?.getCameraState();
      if (hit && camera) {
        const [x, y, z] = hit.point;
        const [cx, cy, cz] = camera.position;
        const distance = Math.hypot(x - cx, y - cy, z - cz);
        const { min, max } = RENDER_RANGES.focusDistance;
        settings.set({
          depthOfField: true,
          focus: "manual",
          focusDistance: Math.min(max, Math.max(min, Math.round(distance * 100) / 100)),
        });
      } else {
        toast.info(t("renderFocusMissed"));
      }
      stop();
    };
    // A click that ends a pick must not also select.
    const swallow = (event: Event) => event.stopImmediatePropagation();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") stop();
    };
    target.addEventListener("pointerdown", onPointerDown, { capture: true });
    target.addEventListener("pointerup", swallow, { capture: true, once: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      target.style.cursor = previousCursor;
      target.removeEventListener("pointerdown", onPointerDown, { capture: true });
      target.removeEventListener("pointerup", swallow, { capture: true });
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [on, pickingFocus, t]);

  if (!on) return null;
  return (
    <canvas
      ref={canvasRef}
      key={generation}
      data-path-trace-canvas
      aria-hidden
      // A transparent background shows the viewport's colour on screen, not
      // the raster model underneath; a saved PNG keeps the transparency.
      style={transparent ? { background: "var(--viewport)" } : undefined}
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
}

export default PathTraceView;
