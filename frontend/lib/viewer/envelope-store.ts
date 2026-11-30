"use client";

/**
 * The envelope tab's state: the opening width, whether only the envelope is
 * drawn, and the last result. The work itself is `ViewerRenderer#computeEnvelope`.
 *
 * A result describes the scene as it was, so it is dropped when the models or
 * their placements change: a stale envelope over a moved model would hide
 * the wrong triangles.
 */

import { create } from "zustand";

import { getActiveRenderer } from "./active-renderer";
import { DEFAULT_EPSG } from "@/config";
import { resolveEpsgCode } from "@/lib/georef/logeoref";
import { effectiveScale } from "@/lib/georef/scale";
import { placementFromSite } from "@/lib/georef/transform";

import { DEFAULT_MIN_SHARE } from "./envelope";
import { envelopeToCityGml, envelopeToCityJson } from "./envelope-city";
import {
  envelopeToGlb,
  envelopeToIfc,
  type EnvelopeElement,
  type EnvelopeGeoreference,
} from "./envelope-export";
import { getModelHandle } from "./loader";
import type { EnvelopeResult } from "./renderer";
import { useViewerStore, type ViewerModel } from "./store";

export type EnvelopeExportFormat = "ifc" | "glb" | "cityjson" | "citygml";

/** How the export is georeferenced, and from what. */
export type ExportGeoreference =
  | { source: "mapConversion" | "site"; georeference: EnvelopeGeoreference; assumedCrs: boolean }
  | { source: "none" };

/**
 * The model's georeferencing as the export writes it: its `IfcMapConversion`
 * and `IfcProjectedCRS` as read (or as last applied in the Georef tab), for
 * coordinates in metres; failing that, one derived from the site's latitude
 * and longitude (LoGeoRef 20 → 50), turned so the model's true north is grid
 * north. A CRS the file does not name is the app's default, and said so.
 */
export function exportGeoreference(model: ViewerModel): ExportGeoreference {
  const geo = model.georeference;
  const unit = geo.lengthUnitScale ?? model.summary.lengthUnitScale ?? 1;
  const crsName = geo.projectedCRS?.name;
  const crs = geo.projectedCRS?.name ? geo.projectedCRS : { name: `EPSG:${DEFAULT_EPSG}` };
  const site =
    geo.site?.latitude !== undefined && geo.site.longitude !== undefined
      ? {
          latitude: geo.site.latitude,
          longitude: geo.site.longitude,
          ...(geo.site.elevation !== undefined ? { elevation: geo.site.elevation * unit } : {}),
        }
      : undefined;

  if (geo.mapConversion) {
    const c = geo.mapConversion;
    return {
      source: "mapConversion",
      assumedCrs: !crsName,
      georeference: {
        crs,
        eastings: c.eastings,
        northings: c.northings,
        orthogonalHeight: c.orthogonalHeight,
        xAxisAbscissa: c.xAxisAbscissa ?? 1,
        xAxisOrdinate: c.xAxisOrdinate ?? 0,
        // Coordinates go out in metres: what is left of Scale is the grid factor.
        scale: effectiveScale(c.scale, unit),
        site,
        ...(geo.context?.trueNorth ? { trueNorth: geo.context.trueNorth } : {}),
      },
    };
  }

  if (site) {
    const epsg = resolveEpsgCode(crsName) ?? DEFAULT_EPSG;
    try {
      const placement = placementFromSite(
        { latitude: site.latitude, longitude: site.longitude, elevation: geo.site?.elevation },
        epsg,
        unit,
      );
      // True north in the model, (x, y), onto grid north. Grid convergence is
      // left out: at a building's scale it is a fraction of a degree.
      const north = geo.context?.trueNorth;
      const angle = north ? Math.PI / 2 - Math.atan2(north[1], north[0]) : 0;
      return {
        source: "site",
        assumedCrs: !crsName,
        georeference: {
          crs: crsName ? crs : { name: `EPSG:${epsg}` },
          eastings: placement.conversion.eastings,
          northings: placement.conversion.northings,
          orthogonalHeight: placement.conversion.orthogonalHeight,
          xAxisAbscissa: Math.cos(angle),
          xAxisOrdinate: Math.sin(angle),
          scale: 1,
          site,
          ...(north ? { trueNorth: north } : {}),
        },
      };
    } catch {
      // A CRS the bundled registry cannot project into: no map position to give.
    }
  }
  return { source: "none" };
}

/** Most windows and doors are narrower than this; a gate or passage is not. */
export const DEFAULT_OPENING_WIDTH = 1.5;
export const MAX_OPENING_WIDTH = 5;

/** What a result was computed with, to tell when the sliders have moved since. */
type EnvelopeSettings = { openingWidth: number; minShare: number; straightEdges: boolean; simplify: boolean };

type EnvelopeState = {
  openingWidth: number;
  /** 0–1: share of its area a triangle must show to be kept whole, else it is patched. */
  minShare: number;
  /** Patch edges along the lines where other faces meet the plane, rather than stepped. */
  straightEdges: boolean;
  /** Merge coplanar neighbours into fewer triangles, the surface unchanged. */
  simplify: boolean;
  showOnly: boolean;
  status: "idle" | "running" | "done" | "error";
  /** 0–1 while running. */
  progress: number;
  result: EnvelopeResult | null;
  computedWith: EnvelopeSettings | null;
  error: string | null;
  /** The format being written, while an export runs. */
  exporting: EnvelopeExportFormat | null;
  setOpeningWidth: (width: number) => void;
  setMinShare: (share: number) => void;
  setStraightEdges: (on: boolean) => void;
  setSimplify: (on: boolean) => void;
  setShowOnly: (on: boolean) => void;
  compute: () => Promise<void>;
  cancel: () => void;
  clear: () => void;
  /** Save the envelope as drawn now, each element carrying only its IFC class. */
  exportAs: (format: EnvelopeExportFormat) => Promise<void>;
};

let running: AbortController | null = null;

export const useEnvelopeStore = create<EnvelopeState>((set, get) => ({
  openingWidth: DEFAULT_OPENING_WIDTH,
  minShare: DEFAULT_MIN_SHARE,
  straightEdges: true,
  simplify: true,
  showOnly: true,
  status: "idle",
  progress: 0,
  result: null,
  computedWith: null,
  error: null,
  exporting: null,

  setOpeningWidth: (openingWidth) => set({ openingWidth }),
  setMinShare: (minShare) => set({ minShare }),
  setStraightEdges: (straightEdges) => set({ straightEdges }),
  setSimplify: (simplify) => set({ simplify }),

  setShowOnly: (showOnly) => {
    set({ showOnly });
    getActiveRenderer()?.setEnvelopeOnly(showOnly && get().result !== null);
  },

  compute: async () => {
    const renderer = getActiveRenderer();
    if (!renderer) return;
    running?.abort();
    const controller = new AbortController();
    running = controller;
    const { openingWidth, minShare, straightEdges, simplify } = get();
    const settings: EnvelopeSettings = { openingWidth, minShare, straightEdges, simplify };
    set({ status: "running", progress: 0, error: null });
    try {
      const result = await renderer.computeEnvelope({
        ...settings,
        signal: controller.signal,
        onProgress: (fraction) => {
          if (running === controller) set({ progress: fraction });
        },
      });
      if (running !== controller) return;
      set({ status: "done", result, computedWith: settings, progress: 1 });
      renderer.setEnvelopeOnly(get().showOnly);
    } catch (error) {
      if (running !== controller) return;
      if (error instanceof DOMException && error.name === "AbortError") {
        set({ status: get().result ? "done" : "idle", progress: 0 });
      } else {
        set({ status: "error", error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (running === controller) running = null;
    }
  },

  cancel: () => running?.abort(),

  clear: () => {
    running?.abort();
    running = null;
    getActiveRenderer()?.clearEnvelope();
    set({ status: "idle", progress: 0, result: null, computedWith: null, error: null });
  },

  exportAs: async (format) => {
    const renderer = getActiveRenderer();
    // The first model shown is the frame: a federation exports where it is drawn, in its coordinates.
    const reference = useViewerStore.getState().models.find((m) => m.visible && m.hasGeometry);
    if (!renderer || !reference || get().exporting) return;
    set({ exporting: format, error: null });
    try {
      const geometry = renderer.getEnvelopeGeometry(reference.summary.id);
      if (!geometry) return;
      // The class of each element, from the model that has it.
      const classes = new Map<string, string>();
      const byModel = new Map<string, number[]>();
      for (const e of geometry.elements) byModel.set(e.modelId, [...(byModel.get(e.modelId) ?? []), e.expressId]);
      for (const [modelId, expressIds] of byModel) {
        const entities = (await getModelHandle(modelId)?.getEntities({ expressIds })) ?? [];
        for (const entity of entities) classes.set(`${modelId}#${entity.expressId}`, entity.type);
      }
      const elements: EnvelopeElement[] = geometry.elements.map((e) => ({
        ifcClass: classes.get(`${e.modelId}#${e.expressId}`) ?? "",
        colour: e.colour,
        positions: e.positions,
      }));
      const shift = reference.coordinates?.originShift ?? [0, 0, 0];
      const georef = exportGeoreference(reference);
      const georeference = georef.source === "none" ? null : georef.georeference;
      const base = `${reference.summary.name.replace(/\.(ifc|ifczip|ifcxml)$/i, "")}-envelope`;
      if (format === "ifc") {
        const fileName = `${base}.ifc`;
        const text = envelopeToIfc(elements, shift, { fileName, projectName: base, georeference });
        download(new Blob([text], { type: "application/x-step" }), fileName);
      } else if (format === "cityjson") {
        const text = envelopeToCityJson(elements, shift, { name: base, georeference });
        download(new Blob([text], { type: "application/city+json" }), `${base}.city.json`);
      } else if (format === "citygml") {
        const text = envelopeToCityGml(elements, shift, { name: base, georeference });
        download(new Blob([text], { type: "application/gml+xml" }), `${base}.gml`);
      } else {
        const glb = await envelopeToGlb(elements, shift, base, georeference);
        download(new Blob([glb], { type: "model/gltf-binary" }), `${base}.glb`);
      }
    } catch (error) {
      set({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      set({ exporting: null });
    }
  },
}));

/** Hand the viewer a file to save: made here, never sent anywhere (AGENTS.md §1). */
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // After the click has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// The scene the result describes is gone.
useViewerStore.subscribe((state, previous) => {
  if (state.models === previous.models && state.placements === previous.placements) return;
  const envelope = useEnvelopeStore.getState();
  if (envelope.result || envelope.status === "running") envelope.clear();
});
