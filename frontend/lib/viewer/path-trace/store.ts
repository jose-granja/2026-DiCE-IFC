"use client";

/**
 * Render's switch (Display → Render) and what the path tracer last reported.
 *
 * Off on every visit and not saved in projects: a path tracer keeps the GPU
 * busy, so it runs only while someone has asked for it. Leaving the viewer
 * turns it off (`PathTraceView`).
 */

import { create } from "zustand";

import { DEFAULT_RENDER_SETTINGS, RENDER_QUALITY_PRESETS } from "./settings";

/** MuTracer's loop statuses, plus our own before it exists and when it cannot start. */
export type PathTraceStatus =
  | "off"
  | "starting"
  | "preparing"
  | "compiling"
  | "previewing"
  | "converging"
  | "denoising"
  | "finished"
  | "error";

export type PathTraceBackend = "webgpu" | "webgl";


type PathTraceState = {
  on: boolean;
  status: PathTraceStatus;
  /** Complete samples of the final image. */
  samples: number;
  maxSamples: number;
  backend: PathTraceBackend | null;
  error: string | null;
  /** Section planes are on: the raster view is cut, the traced one is not. */
  sectioned: boolean;
  setOn: (on: boolean) => void;
  update: (patch: Partial<Omit<PathTraceState, "setOn" | "update" | "on">>) => void;
};

const IDLE = {
  status: "off" as PathTraceStatus,
  samples: 0,
  backend: null,
  error: null,
  sectioned: false,
};

export const usePathTraceStore = create<PathTraceState>((set) => ({
  on: false,
  maxSamples: RENDER_QUALITY_PRESETS[DEFAULT_RENDER_SETTINGS.quality].samples,
  ...IDLE,
  setOn: (on) => set(on ? { on, ...IDLE, status: "starting" } : { on, ...IDLE }),
  update: (patch) => set(patch),
}));
