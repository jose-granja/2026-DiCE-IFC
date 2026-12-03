"use client";

/**
 * A point cloud's photograph, over the 3D view, in one of two ways:
 *
 * - **Photo** — the photograph alone. A 360° panorama is wrapped round a camera
 *   of its own (its own small three.js scene and canvas, so nothing here touches
 *   the model renderer); other photographs are shown flat.
 * - **Over the model** (360° panoramas only) — the model's own camera stands
 *   where the photograph was taken and the photograph is drawn over the model,
 *   faded by a slider, so the building as built and as designed can be compared
 *   from the same point (`renderer.enterPanorama`). Clicking selects the element
 *   under the cursor, as in the model view.
 *
 * Both are turned as the file says, so a direction in the photograph is the
 * same direction in the model. "Back to model" (or Esc) closes either and puts
 * the model camera back exactly where it was.
 *
 * The picture is read out of the file in a worker when it is opened, and nothing
 * leaves the browser (AGENTS.md §1).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import * as THREE from "three";
import { ArrowLeft, ChevronLeft, ChevronRight, Image as ImageIcon, Layers, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import type { PanoramaPhoto } from "@/lib/pointcloud/e57-images";
import { getActiveRenderer } from "@/lib/viewer/active-renderer";
import {
  lookDirection,
  MAX_PANORAMA_FOV,
  MIN_PANORAMA_FOV,
  panoramaGeometry,
  panoramaTexture,
  type PanoramaLook,
} from "@/lib/viewer/panorama-sphere";
import { usePanoramaStore, type PanoramaTarget } from "@/lib/viewer/panorama-store";
import { getPointCloudSource } from "@/lib/viewer/pointcloud-loader";
import { resolveCloudTransform } from "@/lib/viewer/pointcloud-placement";
import { usePointCloudStore } from "@/lib/viewer/pointcloud-store";
import { useViewerStore } from "@/lib/viewer/store";
import { cn } from "@/lib/utils";
import { readPointCloudPhoto } from "@/lib/workers/pointcloud-client";

const RADIUS = 100;
/** Pointer travel, in CSS pixels, past which a press is a drag rather than a click. */
const CLICK_SLOP = 4;

/** Recently opened pictures, so stepping back and forth does not read the file again. */
const pictures = new Map<string, Blob>();
const remember = (key: string, blob: Blob) => {
  pictures.delete(key);
  pictures.set(key, blob);
  while (pictures.size > 8) pictures.delete(pictures.keys().next().value!);
};

export default function PanoramaViewer() {
  const target = usePanoramaStore((state) => state.target);
  return target ? <PanoramaOverlay target={target} /> : null;
}

/**
 * The model camera's heading, so the photograph opens facing the same way —
 * but level: a model is usually looked at from above, and a panorama looked at
 * from above is mostly the ground at the tripod's feet (or, for a partial one,
 * the part of the sphere it does not cover).
 */
function initialView(): PanoramaLook {
  const state = getActiveRenderer()?.getCameraState();
  if (!state) return { yaw: 0, pitch: 0, fov: 75 };
  const dx = state.target[0] - state.position[0];
  const dz = state.target[2] - state.position[2];
  return { yaw: Math.hypot(dx, dz) > 1e-6 ? Math.atan2(dx, -dz) : 0, pitch: 0, fov: 75 };
}

/**
 * Drag to look round (the picture follows the pointer), wheel and +/− to zoom,
 * arrow keys to turn. Shared by both views; `changed` redraws, and `clicked`
 * hears a press that did not become a drag.
 */
function attachLookControls(
  element: HTMLElement,
  look: PanoramaLook,
  changed: () => void,
  clicked?: (offsetX: number, offsetY: number) => void,
): () => void {
  let drag: { id: number; x: number; y: number; startX: number; startY: number } | null = null;
  const perPixel = () => THREE.MathUtils.degToRad(look.fov) / Math.max(1, element.clientHeight);

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY };
    element.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    const step = perPixel();
    look.yaw -= (event.clientX - drag.x) * step;
    look.pitch = THREE.MathUtils.clamp(look.pitch + (event.clientY - drag.y) * step, -1.5, 1.5);
    drag = { ...drag, x: event.clientX, y: event.clientY };
    changed();
  };
  const onPointerUp = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    const travelled = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    drag = null;
    if (clicked && event.type === "pointerup" && travelled <= CLICK_SLOP) {
      const rect = element.getBoundingClientRect();
      clicked(event.clientX - rect.left, event.clientY - rect.top);
    }
  };
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    look.fov = THREE.MathUtils.clamp(look.fov * Math.exp(event.deltaY * 0.001), MIN_PANORAMA_FOV, MAX_PANORAMA_FOV);
    changed();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = THREE.MathUtils.degToRad(5);
    if (event.key === "ArrowLeft") look.yaw -= step;
    else if (event.key === "ArrowRight") look.yaw += step;
    else if (event.key === "ArrowUp") look.pitch = Math.min(1.5, look.pitch + step);
    else if (event.key === "ArrowDown") look.pitch = Math.max(-1.5, look.pitch - step);
    else if (event.key === "+" || event.key === "=") look.fov = Math.max(MIN_PANORAMA_FOV, look.fov / 1.15);
    else if (event.key === "-") look.fov = Math.min(MAX_PANORAMA_FOV, look.fov * 1.15);
    else return;
    event.preventDefault();
    changed();
  };

  element.addEventListener("pointerdown", onPointerDown);
  element.addEventListener("pointermove", onPointerMove);
  element.addEventListener("pointerup", onPointerUp);
  element.addEventListener("pointercancel", onPointerUp);
  element.addEventListener("wheel", onWheel, { passive: false });
  element.addEventListener("keydown", onKeyDown);
  return () => {
    element.removeEventListener("pointerdown", onPointerDown);
    element.removeEventListener("pointermove", onPointerMove);
    element.removeEventListener("pointerup", onPointerUp);
    element.removeEventListener("pointercancel", onPointerUp);
    element.removeEventListener("wheel", onWheel);
    element.removeEventListener("keydown", onKeyDown);
  };
}

function PanoramaOverlay({ target }: { target: PanoramaTarget }) {
  const t = useTranslations("viewer.panorama");
  const close = usePanoramaStore((state) => state.close);
  const open = usePanoramaStore((state) => state.open);
  const mode = usePanoramaStore((state) => state.mode);
  const setMode = usePanoramaStore((state) => state.setMode);
  const opacity = usePanoramaStore((state) => state.opacity);
  const setOpacity = usePanoramaStore((state) => state.setOpacity);
  const clouds = usePointCloudStore((state) => state.clouds);
  const models = useViewerStore((state) => state.models);
  const placements = useViewerStore((state) => state.placements);
  const worldOrigin = useViewerStore((state) => state.worldOrigin);

  const entry = clouds.find((candidate) => candidate.id === target.cloudId);
  const station = entry?.cloud?.stations[target.station];
  const photo = station?.photos[target.photo];
  const rotationY = entry ? resolveCloudTransform(entry, { models, placements, worldOrigin }).transform.rotationY : 0;
  const overlay = mode === "overlay" && photo?.kind === "spherical";

  // Every place in every cloud, for stepping from one to the next.
  const places = useMemo(
    () =>
      clouds.flatMap((cloud) =>
        cloud.status === "ready" && cloud.cloud
          ? cloud.cloud.stations.map((_, station) => ({ cloudId: cloud.id, station }))
          : [],
      ),
    [clouds],
  );
  const placeIndex = places.findIndex((place) => place.cloudId === target.cloudId && place.station === target.station);

  // Where the camera looks, kept across places and across the two views.
  const [startView] = useState(initialView);
  const view = useRef<PanoramaLook>(startView);

  // The cloud was removed, or the file changed under us.
  useEffect(() => {
    if (!photo) close();
  }, [photo, close]);

  // Esc goes back to the model, before the viewer's own shortcuts see it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [close]);

  const key = `${target.cloudId}:${target.station}:${target.photo}`;
  const [picture, setPicture] = useState<{ key: string; blob?: Blob; error?: string } | null>(null);

  // Already read, or nothing to read it from: known now, without waiting for an effect.
  const cached = pictures.get(key);
  const file = getPointCloudSource(target.cloudId);

  useEffect(() => {
    if (!photo || cached || !file) return;
    const read = readPointCloudPhoto(file, photo.image);
    read.done.then(
      (blob) => {
        remember(key, blob);
        setPicture({ key, blob });
      },
      (error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setPicture({ key, error: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => read.cancel();
  }, [key, photo, cached, file]);

  if (!entry || !station || !photo) return null;
  const current = cached
    ? { key, blob: cached, error: undefined }
    : !file
      ? { key, blob: undefined, error: t("noFile") }
      : picture?.key === key
        ? picture
        : null;
  const title = station.name || t("location", { number: target.station + 1 });
  const flatCount = station.photos.length;

  const go = (place: number) => {
    const next = places[(place + places.length) % places.length];
    if (next) open({ ...next, photo: 0 });
  };

  return (
    <div
      data-panorama-viewer={photo.kind}
      data-panorama-mode={overlay ? "overlay" : "photo"}
      role="dialog"
      aria-modal="true"
      aria-label={t("dialog", { name: title })}
      className={cn("absolute inset-0 z-30 flex flex-col overflow-hidden text-white", !overlay && "bg-black")}
    >
      <div className="relative min-h-0 flex-1">
        {current?.blob &&
          (overlay ? (
            <OverlayView
              key={key}
              blob={current.blob}
              photo={photo}
              rotationY={rotationY}
              cloudId={target.cloudId}
              position={station.position}
              opacity={opacity}
              view={view}
              label={title}
            />
          ) : photo.kind === "spherical" ? (
            <SphereView key={key} blob={current.blob} photo={photo} rotationY={rotationY} view={view} label={title} />
          ) : (
            <FlatView key={key} blob={current.blob} alt={photo.name} />
          ))}

        {!current && (
          <p className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-white/80" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            {t("loading")}
          </p>
        )}
        {current?.error && (
          <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-red-300" role="alert">
            {t("failed", { error: current.error })}
          </p>
        )}
      </div>

      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-3 bg-gradient-to-b from-black/70 to-transparent p-3">
        <div className={cn("min-w-0", overlay && "rounded-md bg-black/60 px-2 py-1")}>
          <p className="truncate text-sm font-medium" data-panorama-title>
            {title}
          </p>
          <p className="truncate text-xs text-white/70">
            {entry.name}
            {photo.kind === "flat" && flatCount > 1 && ` · ${photo.name}`}
          </p>
        </div>
        <div className="pointer-events-auto flex shrink-0 items-center gap-2">
          {photo.kind === "spherical" && (
            <div role="group" aria-label={t("modeLabel")} className="flex rounded-md bg-black/50 p-0.5">
              <Button
                size="sm"
                variant={overlay ? "ghost" : "secondary"}
                className={cn("h-7", overlay && "text-white hover:bg-white/15 hover:text-white")}
                aria-pressed={!overlay}
                data-panorama-mode-photo
                onClick={() => setMode("photo")}
              >
                <ImageIcon className="h-4 w-4" aria-hidden />
                {t("modePhoto")}
              </Button>
              <Button
                size="sm"
                variant={overlay ? "secondary" : "ghost"}
                className={cn("h-7", !overlay && "text-white hover:bg-white/15 hover:text-white")}
                aria-pressed={overlay}
                data-panorama-mode-overlay
                onClick={() => setMode("overlay")}
              >
                <Layers className="h-4 w-4" aria-hidden />
                {t("modeOverlay")}
              </Button>
            </div>
          )}
          <Button
            // Where focus lands on opening, so Enter or Space goes straight back.
            autoFocus
            size="sm"
            data-panorama-back
            onClick={close}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            {t("back")}
          </Button>
        </div>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-1.5 bg-gradient-to-t from-black/70 to-transparent p-3">
        {overlay && (
          // On a dark pill: faded towards the model, what is behind may be white.
          <div className="pointer-events-auto flex w-full max-w-sm items-center gap-3 rounded-full bg-black/60 px-4 py-2 text-xs">
            <span>{t("fadeModel")}</span>
            <Slider
              aria-label={t("fade")}
              data-panorama-fade
              min={0}
              max={1}
              step={0.05}
              value={[opacity]}
              onValueChange={([value]) => setOpacity(value)}
            />
            <span>{t("fadePhoto")}</span>
          </div>
        )}
        {photo.kind === "flat" && flatCount > 1 && (
          <div className="pointer-events-auto flex items-center gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label={t("previousPhoto")}
              onClick={() => open({ ...target, photo: (target.photo - 1 + flatCount) % flatCount })}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="min-w-28 text-center text-xs tabular-nums" data-panorama-photo-count>
              {t("photoCount", { index: target.photo + 1, count: flatCount })}
            </span>
            <Button
              variant="secondary"
              size="icon"
              aria-label={t("nextPhoto")}
              onClick={() => open({ ...target, photo: (target.photo + 1) % flatCount })}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        )}
        {places.length > 1 && (
          <div className="pointer-events-auto flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => go(placeIndex - 1)}>
              <ChevronLeft className="h-4 w-4" aria-hidden />
              {t("previousLocation")}
            </Button>
            <span className={cn("min-w-20 text-center text-xs tabular-nums", overlay && "rounded bg-black/60 px-2 py-0.5")}>
              {t("locationCount", { index: placeIndex + 1, count: places.length })}
            </span>
            <Button variant="secondary" size="sm" onClick={() => go(placeIndex + 1)}>
              {t("nextLocation")}
              <ChevronRight className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        )}
        <p className={cn("text-[11px] text-white/70", overlay && "rounded bg-black/60 px-2 py-0.5 text-white/85")}>
          {overlay ? t("overlayHint") : photo.kind === "spherical" ? t("hint") : t("flatHint")}
        </p>
      </div>
    </div>
  );
}

/**
 * The photograph over the model, from where it was taken: the model renderer's
 * own camera is moved there (`enterPanorama`) and put back on unmount. This
 * layer only takes the pointer, so the model shows through it.
 */
function OverlayView({
  blob,
  photo,
  rotationY,
  cloudId,
  position,
  opacity,
  view,
  label,
}: {
  blob: Blob;
  photo: PanoramaPhoto;
  rotationY: number;
  cloudId: string;
  /** The station, in the cloud's own frame. */
  position: [number, number, number];
  opacity: number;
  view: React.RefObject<PanoramaLook>;
  label: string;
}) {
  const t = useTranslations("viewer.panorama");
  const layerRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const opacityRef = useRef(opacity);

  useEffect(() => {
    opacityRef.current = opacity;
    getActiveRenderer()?.setPanoramaOpacity(opacity);
  }, [opacity]);

  useEffect(() => {
    const renderer = getActiveRenderer();
    const layer = layerRef.current!;
    const look = view.current;
    let disposed = false;
    let entered = false;
    let release: (() => void) | null = null;

    const scenePosition = renderer?.pointCloudToScene(cloudId, position);
    if (!renderer || !scenePosition) {
      layer.dataset.panoramaOverlay = "failed";
      return;
    }

    // Something else took the camera (a viewpoint, a fit): the photograph has
    // gone from the model view, so this closes too.
    const stopListening = renderer.onPanoramaExit(() => usePanoramaStore.getState().close());

    panoramaTexture(blob, photo, renderer.gpuLimits).then(
      ({ texture, dispose }) => {
        if (disposed) {
          dispose();
          return;
        }
        release = dispose;
        renderer.enterPanorama({
          position: scenePosition,
          geometry: panoramaGeometry(photo, rotationY),
          texture,
          opacity: opacityRef.current,
          look,
        });
        entered = true;
        layer.dataset.panoramaOverlay = "ready";
        setState("ready");
      },
      () => {
        if (disposed) return;
        layer.dataset.panoramaOverlay = "failed";
        setState("failed");
      },
    );

    const detach = attachLookControls(
      layer,
      look,
      () => {
        renderer.setPanoramaLook(look);
        view.current = { ...look };
      },
      // A click picks what is under it in the model, as a click in the model view does.
      (x, y) => {
        const hit = renderer.pickInspectable(x, y);
        const store = useViewerStore.getState();
        if (hit && hit.kind !== "context") store.select([{ modelId: hit.modelId, expressId: hit.expressId }], "replace");
        else store.clearSelection();
      },
    );

    return () => {
      disposed = true;
      detach();
      stopListening();
      if (entered) renderer.exitPanorama();
      release?.();
    };
  }, [blob, photo, rotationY, cloudId, position, view]);

  return (
    <>
      <div
        ref={layerRef}
        tabIndex={0}
        aria-label={t("overlayLabel", { name: label })}
        data-panorama-overlay="loading"
        className="absolute inset-0 cursor-grab touch-none outline-none active:cursor-grabbing"
      />
      {state === "loading" && (
        <p className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-sm text-white" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          {t("loading")}
        </p>
      )}
      {state === "failed" && (
        <p className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-red-300" role="alert">
          {t("failed", { error: t("decodeFailed") })}
        </p>
      )}
    </>
  );
}

function SphereView({
  blob,
  photo,
  rotationY,
  view,
  label,
}: {
  blob: Blob;
  photo: PanoramaPhoto;
  rotationY: number;
  /** Where the camera looks; shared so the next place opens looking the same way. */
  view: React.RefObject<PanoramaLook>;
  label: string;
}) {
  const t = useTranslations("viewer.panorama");
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const ariaLabel = t("sphereLabel", { name: label });

  useEffect(() => {
    // A canvas per run: once its context is released below, a canvas cannot get
    // another, and development runs every effect twice.
    const host = hostRef.current!;
    const canvas = document.createElement("canvas");
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", ariaLabel);
    canvas.dataset.panoramaCanvas = "loading";
    canvas.className = "h-full w-full cursor-grab touch-none outline-none active:cursor-grabbing";
    host.appendChild(canvas);
    const look = view.current;
    // Kept so the picture on screen can be read back (tests, a future "save view").
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(look.fov, 1, 0.1, RADIUS * 4);
    const geometry = panoramaGeometry(photo, rotationY);
    const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.scale.setScalar(RADIUS);
    scene.add(mesh);
    let release: (() => void) | null = null;
    let disposed = false;

    let frame = 0;
    const render = () => {
      frame = 0;
      camera.fov = look.fov;
      camera.updateProjectionMatrix();
      camera.lookAt(lookDirection(look));
      renderer.render(scene, camera);
      view.current = { ...look };
    };
    const request = () => {
      if (!frame) frame = requestAnimationFrame(render);
    };

    const resize = () => {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (!width || !height) return;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      request();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    panoramaTexture(blob, photo, {
      maxTextureSize: renderer.capabilities.maxTextureSize,
      maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
    }).then(
      ({ texture, dispose }) => {
        if (disposed) {
          dispose();
          return;
        }
        release = dispose;
        material.map = texture;
        material.needsUpdate = true;
        canvas.dataset.panoramaCanvas = "ready";
        setState("ready");
        request();
      },
      () => {
        if (disposed) return;
        canvas.dataset.panoramaCanvas = "failed";
        setState("failed");
      },
    );

    const detach = attachLookControls(canvas, look, request);

    return () => {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      detach();
      geometry.dispose();
      material.dispose();
      release?.();
      renderer.dispose();
      // A second WebGL context per opening would soon hit the browser's limit.
      renderer.forceContextLoss();
      canvas.remove();
    };
  }, [blob, photo, rotationY, view, ariaLabel]);

  return (
    <>
      <div ref={hostRef} className="absolute inset-0" />
      {state === "loading" && (
        <p className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-white/80" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          {t("loading")}
        </p>
      )}
      {state === "failed" && (
        <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-red-300" role="alert">
          {t("failed", { error: t("decodeFailed") })}
        </p>
      )}
    </>
  );
}

function FlatView({ blob, alt }: { blob: Blob; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  // Created and revoked in one effect (AGENTS.md §8b): a memo would hand back a revoked URL.
  useEffect(() => {
    const next = URL.createObjectURL(blob);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mirrors the resource just created; see `lib/bcf/use-snapshot-url.ts`
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url ? (
    // eslint-disable-next-line @next/next/no-img-element -- a local blob, not an optimisable asset
    <img src={url} alt={alt} data-panorama-flat className="absolute inset-0 m-auto max-h-full max-w-full object-contain" />
  ) : null;
}
