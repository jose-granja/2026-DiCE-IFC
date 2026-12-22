/**
 * "Zoom to" for a set of elements: frame them, looking from where the camera
 * already looks from.
 *
 * Shared by the viewport's double-click and the Structure tree (double-click
 * and its right-click menu), so the two cannot frame differently. Keeping the
 * view direction is the point: a fit from the default corner would swing the
 * camera round every time, and the user loses the side they were looking at.
 */

import type { EntityRefLike } from "./context-actions";

type Vec3 = [number, number, number];
type Box = { min: Vec3; max: Vec3 };

/** The renderer methods framing needs; a plain object in tests. */
export type FramingRenderer = {
  boundsOfRefs(refs: EntityRefLike[]): Box | null;
  fitToBounds(bounds: Box | null, direction?: Vec3): void;
  getCameraState(): { position: Vec3; target: Vec3 };
};

/**
 * Frame `refs`. With `isVisible`, only the shown ones are framed — a storey
 * with half its walls hidden is framed round what can be seen — unless none
 * is shown, when all of them are, so "Zoom to" still says where a hidden
 * element is. Returns false when nothing in `refs` has geometry (a spatial
 * node holding only representation-less elements), and leaves the camera.
 */
export function zoomToRefs(
  renderer: FramingRenderer,
  refs: readonly EntityRefLike[],
  isVisible?: (ref: EntityRefLike) => boolean,
): boolean {
  if (refs.length === 0) return false;
  const shown = isVisible ? refs.filter(isVisible) : refs;
  const bounds =
    (shown.length > 0 ? renderer.boundsOfRefs([...shown]) : null) ??
    (shown.length < refs.length ? renderer.boundsOfRefs([...refs]) : null);
  if (!bounds) return false;

  const { position, target } = renderer.getCameraState();
  const direction: Vec3 = [
    position[0] - target[0],
    position[1] - target[1],
    position[2] - target[2],
  ];
  const still = direction.every((value) => Math.abs(value) < 1e-9);
  renderer.fitToBounds(bounds, still ? undefined : direction);
  return true;
}
