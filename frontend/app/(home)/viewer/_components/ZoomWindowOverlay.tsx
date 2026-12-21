"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { getActiveRenderer } from "@/lib/viewer/active-renderer";
import { MIN_WINDOW_PX, type WindowCorner } from "@/lib/viewer/zoom-window";

/**
 * Zoom window: while on, this layer covers the view and takes the pointer, so
 * a drag draws a rectangle instead of orbiting; on release the camera zooms
 * to it (`renderer.zoomToWindow`) and the layer closes. Esc, a right-click or
 * a click without a drag closes it too.
 */
export default function ZoomWindowOverlay({ onClose }: { onClose: () => void }) {
  const t = useTranslations("viewer.canvas");
  // Client coordinates, and where the layer was when the drag began.
  const [drag, setDrag] = useState<{ start: WindowCorner; end: WindowCorner; left: number; top: number } | null>(null);

  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Only this: a half-placed measurement stays, to be finished zoomed in.
      event.preventDefault();
      event.stopImmediatePropagation();
      close.current();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);

  const box = drag && {
    left: Math.min(drag.start.x, drag.end.x) - drag.left,
    top: Math.min(drag.start.y, drag.end.y) - drag.top,
    width: Math.abs(drag.end.x - drag.start.x),
    height: Math.abs(drag.end.y - drag.start.y),
  };

  return (
    <div
      data-zoom-window
      aria-label={t("zoomWindowHint")}
      className="absolute inset-0 z-20 cursor-crosshair touch-none select-none"
      onContextMenu={(event) => {
        event.preventDefault();
        close.current();
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const point = { x: event.clientX, y: event.clientY };
        const { left, top } = event.currentTarget.getBoundingClientRect();
        setDrag({ start: point, end: point, left, top });
      }}
      onPointerMove={(event) => {
        if (!drag) return;
        setDrag({ ...drag, end: { x: event.clientX, y: event.clientY } });
      }}
      onPointerUp={(event) => {
        if (!drag) return;
        const end = { x: event.clientX, y: event.clientY };
        setDrag(null);
        getActiveRenderer()?.zoomToWindow(drag.start, end);
        close.current();
      }}
      onPointerCancel={() => setDrag(null)}
    >
      {!drag && (
        <div className="bg-background/85 text-foreground pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 rounded-md border px-3 py-1.5 text-xs shadow-sm">
          {t("zoomWindowHint")}
        </div>
      )}
      {box && (box.width >= MIN_WINDOW_PX || box.height >= MIN_WINDOW_PX) && (
        <div
          data-zoom-window-rect
          className="border-primary bg-primary/10 pointer-events-none absolute border-2 border-dashed"
          style={box}
        />
      )}
    </div>
  );
}
