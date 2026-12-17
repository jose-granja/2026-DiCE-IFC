/**
 * `IfcGrid` axes and their tags, as ifclite.com draws them in 3D.
 *
 * The engine's symbolic pass does return grid axes, but only those drawn as
 * an `IfcPolyline`: an axis that is an `IfcIndexedPolyCurve`, which is what
 * Revit writes, is skipped without a word, so most real grids would never
 * show. This reads them from the file instead. For each `IfcGrid`, it builds
 * the world matrix of its `IfcLocalPlacement` chain and puts each axis's curve
 * through it, all in metres. The result goes into the render frame the meshes
 * are in (`toRender`, from the adapter: IFC Z-up to render Y-up, less the
 * engine's RTC offset and the render-frame shift).
 *
 * The curves read are polylines, indexed poly curves (with line and arc
 * segments, an arc drawn through its three points) and trimmed lines. A grid
 * of any other curve (a radial grid of circles) is left out, not guessed at.
 *
 * Pure: the file is read through `StepReader`, so this module imports nothing
 * from the engine and is testable on hand-built entities.
 */
import type { GridGeometry, GridTag, Vec3 } from "./types";

/** One STEP instance, with its attributes looked up by name. */
export type StepRecord = { type: string; attr(name: string): unknown };

export type StepReader = {
  /** The instance a reference attribute points at (`12` or `"#12"`). */
  entity(reference: unknown): StepRecord | null;
  /** Express ids of every instance of a type (`IFCGRID`). */
  idsOf(type: string): number[];
};

export type GridOptions = {
  /** File length unit → metres. */
  unitScale: number;
  /** IFC world metres (Z-up) → the meshes' render frame. */
  toRender: (point: Vec3) => Vec3;
};

/** Column-major 4 × 4, as three.js keeps one; translation in metres. */
type Matrix = number[];

const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Segments for a full turn of an arc segment. */
const ARC_SEGMENTS = 64;

export function collectGrids(reader: StepReader, { unitScale, toRender }: GridOptions): GridGeometry {
  const lines: number[] = [];
  const owners: number[] = [];
  const tags: GridTag[] = [];

  for (const gridId of reader.idsOf("IFCGRID")) {
    const grid = reader.entity(gridId);
    if (!grid) continue;
    const placement = placementMatrix(reader, grid.attr("ObjectPlacement"), unitScale, 0);
    for (const axisRef of [...list(grid.attr("UAxes")), ...list(grid.attr("VAxes")), ...list(grid.attr("WAxes"))]) {
      const axis = reader.entity(axisRef);
      if (!axis) continue;
      const local = curvePoints(reader, axis.attr("AxisCurve"), unitScale);
      if (local.length < 2) continue;
      const points = local.map((p) => toRender(transform(placement, p)));
      for (let i = 0; i + 1 < points.length; i++) {
        lines.push(...points[i], ...points[i + 1]);
        owners.push(gridId, gridId);
      }
      const label = text(axis.attr("AxisTag"));
      if (!label) continue;
      const last = points.length - 1;
      tags.push(
        { expressId: gridId, label, end: points[0], direction: unit(subtract(points[0], points[1])) },
        { expressId: gridId, label, end: points[last], direction: unit(subtract(points[last], points[last - 1])) },
      );
    }
  }

  return { lines: new Float32Array(lines), lineOwners: new Uint32Array(owners), tags: dedupeTags(tags) };
}

export function emptyGrids(): GridGeometry {
  return { lines: new Float32Array(0), lineOwners: new Uint32Array(0), tags: [] };
}

/** The `IfcGrid`s that draw something: their ids, for visibility by type. */
export function gridOwners(grids: GridGeometry): Set<number> {
  const owners = new Set<number>(grids.lineOwners);
  for (const tag of grids.tags) owners.add(tag.expressId);
  return owners;
}

/**
 * One bubble per label and plan position. A structural grid is often written
 * once per storey with the same axes, and the bubbles of every storey would
 * be drawn over each other in plan; the lowest is kept, as on ifclite.com.
 * The lines of every storey stay: they mark each floor.
 */
function dedupeTags(tags: GridTag[]): GridTag[] {
  const kept = new Map<string, GridTag>();
  for (const tag of tags) {
    const key = `${tag.label}|${Math.round(tag.end[0] * 100)}|${Math.round(tag.end[2] * 100)}`;
    const previous = kept.get(key);
    if (!previous || tag.end[1] < previous.end[1]) kept.set(key, tag);
  }
  return [...kept.values()];
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

/**
 * World matrix of an `IfcLocalPlacement`: its parent's, then its own
 * `RelativePlacement`. A placement the reader does not know (an
 * `IfcGridPlacement`) counts as the identity; `depth` stops a cyclic file.
 */
function placementMatrix(reader: StepReader, reference: unknown, unitScale: number, depth: number): Matrix {
  const placement = reader.entity(reference);
  if (!placement || depth > 64 || normal(placement.type) !== "IFCLOCALPLACEMENT") return IDENTITY;
  const parent = placement.attr("PlacementRelTo");
  const own = axisPlacement(reader, placement.attr("RelativePlacement"), unitScale);
  return parent === undefined || parent === null || parent === "$"
    ? own
    : multiply(placementMatrix(reader, parent, unitScale, depth + 1), own);
}

/** `IfcAxis2Placement3D` or `2D` as a matrix. */
function axisPlacement(reader: StepReader, reference: unknown, unitScale: number): Matrix {
  const placement = reader.entity(reference);
  if (!placement) return IDENTITY;
  const origin = point(reader, placement.attr("Location"), unitScale) ?? [0, 0, 0];
  const z = unit(direction(reader, placement.attr("Axis")) ?? [0, 0, 1]);
  const ref = direction(reader, placement.attr("RefDirection")) ?? [1, 0, 0];
  // RefDirection projected onto the plane normal to the axis.
  const along = dot(ref, z);
  const x = unit([ref[0] - along * z[0], ref[1] - along * z[1], ref[2] - along * z[2]]);
  const y = cross(z, x);
  return [...x, 0, ...y, 0, ...z, 0, ...origin, 1];
}

function multiply(a: Matrix, b: Matrix): Matrix {
  const out = new Array<number>(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

function transform(m: Matrix, [x, y, z]: Vec3): Vec3 {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

// ---------------------------------------------------------------------------
// Curves
// ---------------------------------------------------------------------------

/** The axis as a polyline in the grid's own frame, metres; empty if unread. */
function curvePoints(reader: StepReader, reference: unknown, unitScale: number): Vec3[] {
  const curve = reader.entity(reference);
  if (!curve) return [];
  switch (normal(curve.type)) {
    case "IFCPOLYLINE":
      return list(curve.attr("Points")).flatMap((p) => {
        const value = point(reader, p, unitScale);
        return value ? [value] : [];
      });
    case "IFCINDEXEDPOLYCURVE":
      return indexedPolyCurve(reader, curve, unitScale);
    case "IFCTRIMMEDCURVE":
      return trimmedLine(reader, curve, unitScale);
    default:
      return [];
  }
}

function indexedPolyCurve(reader: StepReader, curve: StepRecord, unitScale: number): Vec3[] {
  const pointList = reader.entity(curve.attr("Points"));
  if (!pointList) return [];
  const coordinates = list(pointList.attr("CoordList")).flatMap((row) => {
    const values = list(row).map(number);
    if (values.length < 2 || values.some((v) => v === null)) return [];
    return [[values[0]! * unitScale, values[1]! * unitScale, (values[2] ?? 0) * unitScale] as Vec3];
  });

  const segments = list(curve.attr("Segments"));
  if (segments.length === 0) return coordinates;

  const out: Vec3[] = [];
  const at = (index: number) => coordinates[index - 1];
  for (const segment of segments) {
    const { kind, indices } = segmentIndices(segment);
    const corners = indices.map(at);
    if (corners.length < 2 || corners.some((c) => !c)) return coordinates;
    const path = kind === "IFCARCINDEX" && corners.length === 3 ? arcThrough(corners[0], corners[1], corners[2]) : corners;
    // Each segment starts where the last one ended.
    out.push(...(out.length > 0 ? path.slice(1) : path));
  }
  return out;
}

/** `IFCLINEINDEX((1,2))` as the parser hands it back: a typed value, or a bare list. */
function segmentIndices(segment: unknown): { kind: string; indices: number[] } {
  const typed = typedValue(segment);
  if (typed) return { kind: normal(typed.type), indices: list(typed.value).map(number).filter(isNumber) };
  if (Array.isArray(segment)) return { kind: "IFCLINEINDEX", indices: segment.map(number).filter(isNumber) };
  return { kind: "", indices: [] };
}

/**
 * A STEP typed value (`IFCPARAMETERVALUE(2.)`). The parser gives one back as
 * a `[type, value]` pair; `{typed: {type, value}}` is accepted too.
 */
function typedValue(value: unknown): { type: string; value: unknown } | null {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && /^IFC/i.test(value[0])) {
    return { type: value[0], value: value[1] };
  }
  if (value && typeof value === "object" && "typed" in value) {
    const typed = (value as { typed: { type?: string; value?: unknown } }).typed;
    return { type: typed.type ?? "", value: typed.value };
  }
  return null;
}

/** The arc from `a` through `b` to `c`, in their plane; a straight run if they line up. */
function arcThrough(a: Vec3, b: Vec3, c: Vec3): Vec3[] {
  const ab = subtract(b, a);
  const ac = subtract(c, a);
  const normal = cross(ab, ac);
  const area = dot(normal, normal);
  if (area < 1e-12) return [a, c];
  // Circumcentre of the triangle a b c.
  const term1 = scale(cross(normal, ab), dot(ac, ac));
  const term2 = scale(cross(ac, normal), dot(ab, ab));
  const centre = add(a, scale(add(term1, term2), 1 / (2 * area)));
  const radius = length(subtract(a, centre));
  const u = unit(subtract(a, centre));
  const v = unit(cross(unit(normal), u));
  const angle = (p: Vec3) => {
    const d = subtract(p, centre);
    const t = Math.atan2(dot(d, v), dot(d, u));
    return t < 0 ? t + Math.PI * 2 : t;
  };
  const sweep = angle(c);
  const count = Math.max(4, Math.ceil((ARC_SEGMENTS * sweep) / (Math.PI * 2)));
  const out: Vec3[] = [];
  for (let i = 0; i <= count; i++) {
    const t = (sweep * i) / count;
    out.push(add(centre, add(scale(u, radius * Math.cos(t)), scale(v, radius * Math.sin(t)))));
  }
  return out;
}

/**
 * An `IfcTrimmedCurve` over an `IfcLine`, trimmed by points or by parameters
 * (a parameter is a distance along the line's direction vector).
 */
function trimmedLine(reader: StepReader, curve: StepRecord, unitScale: number): Vec3[] {
  const basis = reader.entity(curve.attr("BasisCurve"));
  if (!basis || normal(basis.type) !== "IFCLINE") return [];
  const origin = point(reader, basis.attr("Pnt"), unitScale);
  const vector = reader.entity(basis.attr("Dir"));
  if (!origin || !vector) return [];
  const orientation = direction(reader, vector.attr("Orientation"));
  const magnitude = number(vector.attr("Magnitude"));
  if (!orientation || magnitude === null) return [];
  const step = scale(unit(orientation), magnitude * unitScale);

  const trim = (value: unknown): Vec3 | null => {
    for (const item of list(value)) {
      const asPoint = point(reader, item, unitScale);
      if (asPoint) return asPoint;
    }
    for (const item of list(value)) {
      const parameter = number(item);
      if (parameter !== null) return add(origin, scale(step, parameter));
    }
    return null;
  };
  const start = trim(curve.attr("Trim1"));
  const end = trim(curve.attr("Trim2"));
  return start && end ? [start, end] : [];
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

function point(reader: StepReader, reference: unknown, unitScale: number): Vec3 | null {
  const entity = reader.entity(reference);
  if (!entity || normal(entity.type) !== "IFCCARTESIANPOINT") return null;
  const values = list(entity.attr("Coordinates")).map(number);
  if (values.length < 2 || values.some((v) => v === null)) return null;
  return [values[0]! * unitScale, values[1]! * unitScale, (values[2] ?? 0) * unitScale];
}

function direction(reader: StepReader, reference: unknown): Vec3 | null {
  const entity = reader.entity(reference);
  if (!entity) return null;
  const values = list(entity.attr("DirectionRatios")).map(number);
  if (values.length < 2 || values.some((v) => v === null)) return null;
  const result: Vec3 = [values[0]!, values[1]!, values[2] ?? 0];
  return length(result) > 0 ? result : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A STEP number in any of the parser's shapes: `1`, `{real: 1}`, a typed value. */
function number(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const typed = typedValue(value);
  if (typed) return number(typed.value);
  if (value && typeof value === "object" && "real" in value && typeof value.real === "number") return value.real;
  return null;
}

function isNumber(value: number | null): value is number {
  return value !== null;
}

function text(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const typed = typedValue(value);
  return typed ? text(typed.value) : "";
}

function normal(type: string): string {
  return type.replaceAll("_", "").toUpperCase();
}

// ---------------------------------------------------------------------------
// Vectors
// ---------------------------------------------------------------------------

function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function length(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function unit(a: Vec3): Vec3 {
  const l = length(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
}
