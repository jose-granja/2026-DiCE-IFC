"use client";

/**
 * Comparing two loaded models: which two, how, and the answer.
 *
 * Each model's worker fingerprints its own model (a second mesh pass with
 * geometry hashing on), and the base model's worker classifies the pair — so
 * neither the models nor the work ever reach the UI thread, and nothing
 * leaves the browser. Fingerprints are kept per model for the session: a
 * second comparison with another scope, or against a third model, does not
 * pay for the mesh pass again.
 *
 * The result reaches the viewport through `compareView` in the viewer store
 * (applied by `CompareSync`), never through `hidden` or `colouring`, so ending
 * a comparison leaves the user's own visibility exactly as it was.
 */

import { create } from "zustand";

import type {
  ComparisonOptions,
  ComparisonScope,
  ComparisonState,
  ModelComparison,
  ModelFingerprints,
} from "@/lib/ifc/types";
import { getModelHandle } from "@/lib/viewer/loader";

import { ALL_SHOWN, type ShownStates } from "./view";

export type CompareStatus = "idle" | "fingerprinting" | "comparing" | "done" | "failed";

/**
 * Left out unless the user says otherwise: an opening is the void a door or
 * window leaves in a wall, so deleting the window deletes it too, and it
 * would be reported as a second change for the same edit.
 */
export const DEFAULT_EXCLUDED_TYPES = ["IfcOpeningElement"];

export type CompareResult = {
  baseModelId: string;
  headModelId: string;
  comparison: ModelComparison;
};

type CompareState = {
  baseModelId: string | null;
  headModelId: string | null;
  scope: ComparisonScope;
  matchByContent: boolean;
  ignoreOpenings: boolean;

  status: CompareStatus;
  error: string | null;
  result: CompareResult | null;
  shown: ShownStates;
  /** The result row in focus, by its key. */
  focusedKey: string | null;

  setBase: (id: string | null) => void;
  setHead: (id: string | null) => void;
  swap: () => void;
  setScope: (scope: ComparisonScope) => void;
  setMatchByContent: (on: boolean) => void;
  setIgnoreOpenings: (on: boolean) => void;
  toggleShown: (state: ComparisonState) => void;
  focus: (key: string | null) => void;
  run: () => Promise<void>;
  /** End the comparison: the viewport goes back to how it was. */
  clear: () => void;
  /** A model was closed: forget its fingerprints, and the result if it was in it. */
  forgetModel: (id: string) => void;
};

const fingerprints = new Map<string, Promise<ModelFingerprints>>();

function fingerprintsOf(modelId: string): Promise<ModelFingerprints> {
  let pending = fingerprints.get(modelId);
  if (!pending) {
    const handle = getModelHandle(modelId);
    if (!handle) return Promise.reject(new Error("model-not-loaded"));
    pending = handle.getComparisonFingerprints();
    // A failure is not remembered: the next attempt asks again.
    pending.catch(() => fingerprints.delete(modelId));
    fingerprints.set(modelId, pending);
  }
  return pending;
}

/** Bumped by every run and by `clear`, so a slow answer to an old question is dropped. */
let generation = 0;

export const useCompareStore = create<CompareState>((set, get) => ({
  baseModelId: null,
  headModelId: null,
  scope: "both",
  matchByContent: true,
  ignoreOpenings: true,

  status: "idle",
  error: null,
  result: null,
  shown: ALL_SHOWN,
  focusedKey: null,

  setBase: (baseModelId) => set({ baseModelId }),
  setHead: (headModelId) => set({ headModelId }),
  swap: () => set((state) => ({ baseModelId: state.headModelId, headModelId: state.baseModelId })),
  setScope: (scope) => {
    set({ scope });
    if (get().result) void get().run();
  },
  setMatchByContent: (matchByContent) => {
    set({ matchByContent });
    if (get().result) void get().run();
  },
  setIgnoreOpenings: (ignoreOpenings) => {
    set({ ignoreOpenings });
    if (get().result) void get().run();
  },
  toggleShown: (state) => set((s) => ({ shown: { ...s.shown, [state]: !s.shown[state] } })),
  focus: (focusedKey) => set({ focusedKey }),

  run: async () => {
    const { baseModelId, headModelId, scope, matchByContent, ignoreOpenings } = get();
    if (!baseModelId || !headModelId || baseModelId === headModelId) return;
    const handle = getModelHandle(baseModelId);
    if (!handle || !getModelHandle(headModelId)) {
      set({ status: "failed", error: "model-not-loaded" });
      return;
    }
    const run = ++generation;
    set({ status: "fingerprinting", error: null });
    try {
      const [base, head] = await Promise.all([fingerprintsOf(baseModelId), fingerprintsOf(headModelId)]);
      if (run !== generation) return;
      set({ status: "comparing" });
      const options: ComparisonOptions = {
        scope,
        matchByContent,
        excludeTypes: ignoreOpenings ? DEFAULT_EXCLUDED_TYPES : [],
      };
      const comparison = await handle.compareModels(base, head, options);
      if (run !== generation) return;
      const previous = get().result;
      const samePair = previous?.baseModelId === baseModelId && previous?.headModelId === headModelId;
      set({
        status: "done",
        result: { baseModelId, headModelId, comparison },
        // Re-running with another scope keeps what the user chose to see.
        shown: samePair ? get().shown : ALL_SHOWN,
        focusedKey: samePair ? get().focusedKey : null,
      });
    } catch (error) {
      if (run !== generation) return;
      set({ status: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  },

  clear: () => {
    generation += 1;
    set({ status: "idle", error: null, result: null, shown: ALL_SHOWN, focusedKey: null });
  },

  forgetModel: (id) => {
    fingerprints.delete(id);
    const { baseModelId, headModelId, result } = get();
    if (result && (result.baseModelId === id || result.headModelId === id)) get().clear();
    if (baseModelId === id) set({ baseModelId: null });
    if (headModelId === id) set({ headModelId: null });
  },
}));
