/**
 * Zoom window: drag a rectangle on the view and the camera zooms until it
 * fills the screen. The arithmetic, apart from the renderer.
 *
 * The camera keeps its direction; it moves so the point at the rectangle's
 * middle comes to the middle of the screen, and its distance to that point is
 * multiplied by how much of the view the rectangle took (its larger side), so
 * the whole rectangle stays in view.
 */

import type { Vec3 } from "@/lib/ifc/types";

/** A drag shorter than this, on either side, is a click, not a window. */
export const MIN_WINDOW_PX = 8;

export type WindowCorner = { x: number; y: number };

export type ZoomWindow = {
  /** The rectangle's middle, in normalised device coordinates (−1…1, y up). */
  centre: { x: number; y: number };
  /** In pixels, from the view's top-left. */
  centrePx: WindowCorner;
  /** What to multiply the camera's distance by (or divide an orthographic zoom by): below 1 is closer. */
  factor: number;
};

/**
 * The zoom a rectangle between `a` and `b` asks for, in a view `width` ×
 * `height` pixels; both corners measured from the view's top-left. Null when
 * the drag is too small to be meant as a window, or the view has no size.
 */
export function zoomWindow(a: WindowCorner, b: WindowCorner, width: number, height: number): ZoomWindow | null {
  if (!(width > 0) || !(height > 0)) return null;
  // Only the part inside the view counts.
  const clampX = (x: number) => Math.min(Math.max(x, 0), width);
  const clampY = (y: number) => Math.min(Math.max(y, 0), height);
  const left = clampX(Math.min(a.x, b.x));
  const right = clampX(Math.max(a.x, b.x));
  const top = clampY(Math.min(a.y, b.y));
  const bottom = clampY(Math.max(a.y, b.y));
  const w = right - left;
  const h = bottom - top;
  if (w < MIN_WINDOW_PX || h < MIN_WINDOW_PX) return null;
  const centrePx = { x: (left + right) / 2, y: (top + bottom) / 2 };
  return {
    centre: { x: (centrePx.x / width) * 2 - 1, y: -(centrePx.y / height) * 2 + 1 },
    centrePx,
    factor: Math.max(w / width, h / height),
  };
}

/**
 * Where a perspective camera goes to look at `point` from the same direction
 * (`forward`, unit length), its depth to it scaled by `factor`; never nearer
 * than `minDistance`. Null when the point is not in front of the camera.
 */
export function windowCameraPosition(
  position: Vec3,
  forward: Vec3,
  point: Vec3,
  factor: number,
  minDistance: number,
): Vec3 | null {
  const depth =
    (point[0] - position[0]) * forward[0] +
    (point[1] - position[1]) * forward[1] +
    (point[2] - position[2]) * forward[2];
  if (!(depth > 0) || !(factor > 0)) return null;
  const distance = Math.max(depth * factor, minDistance);
  return [point[0] - forward[0] * distance, point[1] - forward[1] * distance, point[2] - forward[2] * distance];
}
