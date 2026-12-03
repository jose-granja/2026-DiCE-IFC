"use client";

/**
 * Which photograph is open, if any.
 *
 * Opening one shows the photograph over the 3D view (`PanoramaViewer`), either
 * on its own (`"photo"`) or, for a 360° panorama, laid over the model from
 * where it was taken (`"overlay"`, faded by `opacity`). Closing it puts the
 * model camera back as it was. The mode and fade are kept between openings, so
 * walking from one place to the next keeps the same comparison. Kept apart
 * from the point-cloud store, which holds what was loaded rather than what is
 * being looked at.
 */

import { create } from "zustand";

export type PanoramaTarget = {
  cloudId: string;
  /** Index into the cloud's `stations`. */
  station: number;
  /** Index into that station's `photos`. */
  photo: number;
};

export type PanoramaMode = "photo" | "overlay";

type PanoramaState = {
  target: PanoramaTarget | null;
  mode: PanoramaMode;
  /** How much of the photograph shows over the model in `"overlay"`: 0 model only, 1 photograph only. */
  opacity: number;
  setMode: (mode: PanoramaMode) => void;
  setOpacity: (opacity: number) => void;
  open: (target: PanoramaTarget) => void;
  close: () => void;
  /** Close the photograph if it belongs to a cloud that has gone. */
  forgetCloud: (cloudId: string) => void;
};

export const usePanoramaStore = create<PanoramaState>((set, get) => ({
  target: null,
  mode: "photo",
  opacity: 0.5,
  setMode: (mode) => set({ mode }),
  setOpacity: (opacity) => set({ opacity: Math.min(1, Math.max(0, opacity)) }),
  open: (target) => set({ target }),
  close: () => set({ target: null }),
  forgetCloud: (cloudId) => {
    if (get().target?.cloudId === cloudId) set({ target: null });
  },
}));
