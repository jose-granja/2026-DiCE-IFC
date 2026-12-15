"use client";

/**
 * The Render session currently tracing, for the controls that act on its image
 * (Save PNG). A module-level reference, as `active-renderer.ts` is for the
 * viewer: the controls live in the Display popover, not under the canvas.
 * Null whenever Render is off or still starting.
 */

type ActivePathTrace = { toPng(): Promise<Blob> };

let active: ActivePathTrace | null = null;

export function setActivePathTrace(session: ActivePathTrace | null) {
  active = session;
}

export function getActivePathTrace(): ActivePathTrace | null {
  return active;
}
