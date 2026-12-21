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

/** A rectangle in normalised device coordinates (−1…1, y up). */
export type WindowBounds = { left: number; right: number; bottom: number; top: number };

export type ZoomWindow = {
  /** The rectangle's middle, in normalised device coordinates (−1…1, y up). */
  centre: { x: number; y: number };
  /** In pixels, from the view's top-left. */
  centrePx: WindowCorner;
  /** The rectangle's sides, in normalised device coordinates (y up). */
  bounds: WindowBounds;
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
  const ndcX = (x: number) => (x / width) * 2 - 1;
  const ndcY = (y: number) => -(y / height) * 2 + 1;
  return {
    centre: { x: ndcX(centrePx.x), y: ndcY(centrePx.y) },
    centrePx,
    bounds: { left: ndcX(left), right: ndcX(right), bottom: ndcY(bottom), top: ndcY(top) },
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

/**
 * Of the vertices drawn by `index` (`start`, `count`; or the first `count`
 * positions when there is no index), the one that lands inside `bounds`
 * nearest `centre`, through `toClip` (column-major 4 × 4, model to clip space,
 * as three's `Matrix4.elements`). Only a vertex in front of the camera counts,
 * and only one `accept` takes (a section plane may have cut it away); `accept`
 * is asked only of a vertex nearer the middle than the best so far. Null when
 * none does.
 *
 * What a window is drawn round when its middle is empty — a thin alignment, a
 * rail seen from a kilometre off — so the zoom goes to the depth of what was
 * framed, not to the old orbit target's, which can be anywhere.
 */
export function nearestVertexInWindow(
  positions: ArrayLike<number>,
  index: ArrayLike<number> | null,
  start: number,
  count: number,
  toClip: ArrayLike<number>,
  bounds: WindowBounds,
  centre: { x: number; y: number },
  accept: (vertex: number) => boolean = () => true,
): { vertex: number; distanceSq: number } | null {
  const m = toClip;
  let best = -1;
  let bestSq = Infinity;
  for (let i = start; i < start + count; i++) {
    const v = index ? index[i] : i;
    const x = positions[v * 3];
    const y = positions[v * 3 + 1];
    const z = positions[v * 3 + 2];
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (!(w > 0)) continue;
    const nx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
    if (nx < bounds.left || nx > bounds.right) continue;
    const ny = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
    if (ny < bounds.bottom || ny > bounds.top) continue;
    const nz = (m[2] * x + m[6] * y + m[10] * z + m[14]) / w;
    if (nz < -1 || nz > 1) continue;
    const dx = nx - centre.x;
    const dy = ny - centre.y;
    const sq = dx * dx + dy * dy;
    if (sq >= bestSq || !accept(v)) continue;
    best = v;
    bestSq = sq;
  }
  return best < 0 ? null : { vertex: best, distanceSq: bestSq };
}
