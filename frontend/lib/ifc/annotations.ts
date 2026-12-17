/**
 * `IfcAnnotation` curves and text, as ifclite.com draws them in 3D.
 *
 * The engine's body pass meshes an annotation's fill areas
 * (`IfcAnnotationFillArea`) like any surface, but not its curves or its text:
 * those are symbolic, and come from `parseSymbolicRepresentations` as 2D
 * primitives on a plan — `x` along render x, `y` along render z, at a height
 * `worldY` — already in the RTC frame the meshes are in when that pass is
 * handed the same frame. Each is lifted to 3D at its height
 * (`render = (x, worldY, y)`), less the render-frame shift the meshes were
 * given after it.
 *
 * Only `IfcAnnotation` owners are kept, as on ifclite.com: the same pass also
 * returns every element's `Axis` and `Plan` curves (a beam's axis, a door's
 * swing), which are not annotations and would draw as stray lines in 3D.
 *
 * Pure: the engine's collection is read through the structural types below,
 * so this module imports nothing from the engine and the conversion is
 * testable on hand-built primitives.
 */
import type { AnnotationGeometry, AnnotationText, Vec3 } from "./types";

/** What the engine's symbolic primitives have in common. */
type Owned = { expressId: number; ifcType: string; worldY: number; free?: () => void };

export type SymbolicPolylineLike = Owned & {
  points: Float32Array;
  pointCount: number;
  isClosed: boolean;
};

export type SymbolicCircleLike = Owned & {
  centerX: number;
  centerY: number;
  radius: number;
  startAngle: number;
  endAngle: number;
  isFullCircle: boolean;
};

export type SymbolicTextLike = Owned & {
  content: string;
  x: number;
  y: number;
  height: number;
  alignment: string;
  colorR: number;
  colorG: number;
  colorB: number;
  colorA: number;
};

/** The engine's `SymbolicRepresentationCollection`, as far as it is read here. */
export type SymbolicCollectionLike = {
  polylineCount: number;
  circleCount: number;
  textCount: number;
  getPolyline(index: number): SymbolicPolylineLike | undefined;
  getCircle(index: number): SymbolicCircleLike | undefined;
  getText(index: number): SymbolicTextLike | undefined;
};

/** Segments for a full circle; an arc gets its share, never fewer than 4. */
const CIRCLE_SEGMENTS = 64;

function isAnnotation(ifcType: string): boolean {
  return ifcType.replaceAll("_", "").toUpperCase() === "IFCANNOTATION";
}

/**
 * Every `IfcAnnotation` curve and text in `collection`, in render space.
 *
 * `renderShift` is the render-frame shift applied to the meshes after the
 * engine's RTC frame (`CoordinateHandler.originShift`, normally zero).
 * Primitives whose height the engine could not resolve (`worldY` NaN) are
 * left out rather than drawn at an invented height. Each handle is freed as
 * it is read: they own WASM memory.
 */
export function collectAnnotations(
  collection: SymbolicCollectionLike,
  renderShift: Vec3 = [0, 0, 0],
): AnnotationGeometry {
  const [sx, sy, sz] = renderShift;
  const lines: number[] = [];
  const owners: number[] = [];
  const texts: AnnotationText[] = [];

  const segment = (owner: number, y: number, x1: number, z1: number, x2: number, z2: number) => {
    lines.push(x1 - sx, y - sy, z1 - sz, x2 - sx, y - sy, z2 - sz);
    owners.push(owner, owner);
  };

  const read = <T extends Owned>(get: (index: number) => T | undefined, count: number, take: (item: T) => void) => {
    for (let i = 0; i < count; i++) {
      const item = get(i);
      if (!item) continue;
      try {
        if (isAnnotation(item.ifcType) && Number.isFinite(item.worldY)) take(item);
      } finally {
        item.free?.();
      }
    }
  };

  read((i) => collection.getPolyline(i), collection.polylineCount, (line) => {
    const { points, pointCount, expressId, worldY } = line;
    for (let j = 0; j + 1 < pointCount; j++) {
      segment(expressId, worldY, points[j * 2], points[j * 2 + 1], points[j * 2 + 2], points[j * 2 + 3]);
    }
    if (line.isClosed && pointCount > 2) {
      const last = (pointCount - 1) * 2;
      segment(expressId, worldY, points[last], points[last + 1], points[0], points[1]);
    }
  });

  read((i) => collection.getCircle(i), collection.circleCount, (circle) => {
    const { centerX, centerY, radius, expressId, worldY } = circle;
    const start = circle.isFullCircle ? 0 : circle.startAngle;
    const end = circle.isFullCircle ? Math.PI * 2 : circle.endAngle;
    const sweep = end - start;
    const count = Math.max(4, Math.ceil((CIRCLE_SEGMENTS * Math.abs(sweep)) / (Math.PI * 2)));
    for (let j = 0; j < count; j++) {
      const a1 = start + (sweep * j) / count;
      const a2 = start + (sweep * (j + 1)) / count;
      segment(
        expressId,
        worldY,
        centerX + radius * Math.cos(a1),
        centerY + radius * Math.sin(a1),
        centerX + radius * Math.cos(a2),
        centerY + radius * Math.sin(a2),
      );
    }
  });

  read((i) => collection.getText(i), collection.textCount, (text) => {
    // The engine decodes IFC string escapes already; decoding again would
    // collapse an authored `\\`.
    const content = text.content.trim();
    if (!content) return;
    texts.push({
      expressId: text.expressId,
      content,
      position: [text.x - sx, text.worldY - sy, text.y - sz],
      height: text.height > 0 ? text.height : DEFAULT_TEXT_HEIGHT,
      alignment: text.alignment || "bottom-left",
      colour: text.colorA > 0 ? [text.colorR, text.colorG, text.colorB, text.colorA] : undefined,
    });
  });

  return {
    lines: new Float32Array(lines),
    lineOwners: new Uint32Array(owners),
    texts,
  };
}

/** Metres; what the engine itself assumes for a literal with no extent. */
const DEFAULT_TEXT_HEIGHT = 0.18;

export function emptyAnnotations(): AnnotationGeometry {
  return { lines: new Float32Array(0), lineOwners: new Uint32Array(0), texts: [] };
}

/** The `IfcAnnotation`s that draw something: their ids, for visibility by type. */
export function annotationOwners(annotations: AnnotationGeometry): Set<number> {
  const owners = new Set<number>(annotations.lineOwners);
  for (const text of annotations.texts) owners.add(text.expressId);
  return owners;
}
