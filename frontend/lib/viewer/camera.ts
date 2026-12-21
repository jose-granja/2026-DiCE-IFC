import type { Vec3 } from "@/lib/ifc/types";

export type CameraProjection = "perspective" | "orthographic";

export type StandardView =
  | "isometric"
  | "top"
  | "bottom"
  | "front"
  | "back"
  | "left"
  | "right";

/** Camera position relative to its orbit target for the named building view. */
export function standardViewDirection(view: StandardView): Vec3 {
  switch (view) {
    case "top":
      return [0, 1, 0];
    case "bottom":
      return [0, -1, 0];
    case "front":
      return [0, 0, 1];
    case "back":
      return [0, 0, -1];
    case "left":
      return [-1, 0, 0];
    case "right":
      return [1, 0, 0];
    case "isometric":
      return [1, 0.8, 1];
  }
}

/** Visible vertical span that makes a projection switch keep the same scale. */
export function perspectiveViewHeight(distance: number, fovDegrees: number): number {
  return 2 * distance * Math.tan((fovDegrees * Math.PI) / 360);
}

/** Camera distance that gives a perspective view the requested vertical span. */
export function perspectiveDistance(viewHeight: number, fovDegrees: number): number {
  return viewHeight / (2 * Math.tan((fovDegrees * Math.PI) / 360));
}

/**
 * The nearest a perspective camera's near plane goes, and twice it the nearest
 * a zoom brings the camera to what it zooms to. A millimetre: the depth
 * buffer is logarithmic, so a near plane this close costs no precision, and a
 * kilometres-long alignment can still be zoomed down to a rail fastening.
 */
export const MIN_NEAR = 0.001;

/**
 * The near plane for a perspective camera `distance` from what it zoomed to: a
 * thousandth of that distance, so the plane never cuts into it, but never
 * further than `fitted`, the plane fitted to the whole model. A near plane
 * fixed when the model is framed would hold the zoom metres short of the
 * surface on a model kilometres long.
 */
export function nearForDistance(distance: number, fitted: number): number {
  if (!(distance > 0)) return fitted;
  return Math.min(fitted, Math.max(distance / 1000, MIN_NEAR));
}

/** Distance that fits a bounding sphere inside both perspective field angles. */
export function perspectiveFitDistance(radius: number, fovDegrees: number, aspect: number): number {
  const verticalHalfAngle = (fovDegrees * Math.PI) / 360;
  const horizontalHalfAngle = Math.atan(Math.tan(verticalHalfAngle) * Math.max(aspect, 0.0001));
  return radius / Math.sin(Math.min(verticalHalfAngle, horizontalHalfAngle));
}

/** Symmetric orthographic planes for a vertical span and viewport aspect. */
export function orthographicPlanes(viewHeight: number, aspect: number) {
  const halfHeight = Math.max(viewHeight / 2, 0.0001);
  const halfWidth = halfHeight * Math.max(aspect, 0.0001);
  return {
    left: -halfWidth,
    right: halfWidth,
    top: halfHeight,
    bottom: -halfHeight,
  };
}

