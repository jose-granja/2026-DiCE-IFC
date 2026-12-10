"use client";

/**
 * Render's settings, kept in this browser (`dice-ifc.render-settings`) so the
 * look someone set up is there next time; read through `readRenderSettings`,
 * so a copy from another version cannot break the viewer. Loaded after mount
 * (`load`), never while the store is created: the server has no storage, and
 * seeding from it would leave the controls showing the server's values
 * (AGENTS.md §2a).
 *
 * An HDRI is not saved: it is a file the user opened, and stays in memory
 * for the session. Nothing here leaves the device.
 */

import type * as THREE from "three";
import { create } from "zustand";

import { DEFAULT_RENDER_SETTINGS, readRenderSettings, type RenderSettings } from "./settings";

export const RENDER_SETTINGS_KEY = "dice-ifc.render-settings";

/** An opened `.hdr`, decoded: linear float RGBA, equirectangular. */
export type RenderHdri = { name: string; texture: THREE.DataTexture };

type RenderSettingsState = {
  settings: RenderSettings;
  hdri: RenderHdri | null;
  /** The next click on the model sets the focus distance. */
  pickingFocus: boolean;
  set: (patch: Partial<RenderSettings>) => void;
  reset: () => void;
  load: () => void;
  setHdri: (hdri: RenderHdri | null) => void;
  setPickingFocus: (on: boolean) => void;
};

function save(settings: RenderSettings) {
  try {
    localStorage.setItem(RENDER_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage blocked or full: the settings still apply for this visit.
  }
}

export const useRenderSettingsStore = create<RenderSettingsState>((set, get) => ({
  settings: { ...DEFAULT_RENDER_SETTINGS },
  hdri: null,
  pickingFocus: false,
  set: (patch) => {
    const settings = readRenderSettings({ ...get().settings, ...patch });
    save(settings);
    set({ settings });
  },
  reset: () => {
    save({ ...DEFAULT_RENDER_SETTINGS });
    set({ settings: { ...DEFAULT_RENDER_SETTINGS } });
  },
  load: () => {
    let stored: unknown = null;
    try {
      const text = localStorage.getItem(RENDER_SETTINGS_KEY);
      stored = text ? JSON.parse(text) : null;
    } catch {
      stored = null;
    }
    if (stored) set({ settings: readRenderSettings(stored) });
  },
  setHdri: (hdri) => {
    const previous = get().hdri;
    if (previous && previous.texture !== hdri?.texture) previous.texture.dispose();
    set({ hdri });
  },
  setPickingFocus: (pickingFocus) => set({ pickingFocus }),
}));
