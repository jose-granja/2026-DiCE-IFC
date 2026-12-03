"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Camera } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getActiveRenderer } from "@/lib/viewer/active-renderer";
import { usePanoramaStore } from "@/lib/viewer/panorama-store";
import { usePointCloudStore } from "@/lib/viewer/pointcloud-store";

type Marker = { key: string; cloudId: string; station: number; label: string; local: [number, number, number] };
type Placed = { key: string; x: number; y: number };

/**
 * Where a point cloud's photographs were taken: a button over each place, which
 * opens the photograph (`PanoramaViewer`).
 *
 * Laid over the canvas like the BCF pins: each frame the places are taken
 * through the cloud's placement and projected, and React only hears of it
 * when a marker has actually moved.
 */
export default function PanoramaMarkers({ ready }: { ready: boolean }) {
  const t = useTranslations("viewer.panorama");
  const clouds = usePointCloudStore((state) => state.clouds);
  const open = usePanoramaStore((state) => state.target !== null);

  const markers = useMemo<Marker[]>(
    () =>
      clouds.flatMap((entry) =>
        entry.status === "ready" && entry.cloud && entry.visible && entry.showPhotos
          ? entry.cloud.stations.map((station, index) => ({
              key: `${entry.id}:${index}`,
              cloudId: entry.id,
              station: index,
              label: station.name || t("location", { number: index + 1 }),
              local: station.position,
            }))
          : [],
      ),
    [clouds, t],
  );

  const [placed, setPlaced] = useState<Placed[]>([]);

  useEffect(() => {
    if (!ready || open || markers.length === 0) return;
    let frame = 0;
    let previous = "";
    const tick = () => {
      const renderer = getActiveRenderer();
      const next: Placed[] = [];
      if (renderer) {
        for (const marker of markers) {
          const scene = renderer.pointCloudToScene(marker.cloudId, marker.local);
          if (!scene) continue;
          const screen = renderer.projectPoint(scene);
          if (screen.visible) next.push({ key: marker.key, x: Math.round(screen.x), y: Math.round(screen.y) });
        }
      }
      const key = JSON.stringify(next);
      if (key !== previous) {
        previous = key;
        setPlaced(next);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [markers, ready, open]);

  if (!ready || open || markers.length === 0) return null;
  const byKey = new Map(markers.map((marker) => [marker.key, marker]));

  return (
    <div data-panorama-markers className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {placed.map((point) => {
        const marker = byKey.get(point.key);
        if (!marker) return null;
        return (
          <Tooltip key={point.key}>
            <TooltipTrigger asChild>
              <button
                type="button"
                data-panorama-marker={marker.label}
                aria-label={t("open", { name: marker.label })}
                className="border-primary bg-background text-primary focus-visible:outline-ring pointer-events-auto absolute flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 shadow-md hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-4"
                style={{ left: point.x, top: point.y }}
                onClick={() =>
                  usePanoramaStore.getState().open({ cloudId: marker.cloudId, station: marker.station, photo: 0 })
                }
              >
                <Camera className="h-3.5 w-3.5" aria-hidden />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{marker.label}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
