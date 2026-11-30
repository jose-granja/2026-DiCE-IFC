/**
 * Straight edges for the envelope's patches.
 *
 * A patch is found by cutting a dropped triangle into pieces and keeping the
 * ones seen (`envelope.ts`), so its outline steps along the piece grid. But
 * what hides the rest of a slab top is usually something standing on it or
 * passing through it — the façade wall — and where that meets the slab's plane
 * is a line: the wall's bottom edge, or where its faces cross the plane. So:
 *
 * 1. **Cutting lines**: every other triangle that touches or crosses the
 *    dropped triangle's plane (within `PLANE_TOLERANCE`) meets it along a
 *    segment. Those near the visible pieces are kept.
 * 2. **Regions**: the triangle is split, convex polygon by convex polygon,
 *    along the line of each kept segment.
 * 3. **Choice**: a region mostly covered by visible pieces is the patch there,
 *    exactly, its edges on the wall's lines. Anywhere else the pieces stay, cut
 *    to the region, as before — where no face meets the plane there is no
 *    better line to follow.
 *
 * Everything is in the dropped triangle's own plane, in 2D: `u` along its first
 * edge, `v` across it.
 */

/** How far from a plane a corner may be and still count as on it, in metres. */
export const PLANE_TOLERANCE = 0.05;
/** A region at least this covered by visible pieces is kept whole. */
export const REGION_COVERAGE = 0.5;
/** Shorter cutting segments, and thinner regions, are noise. */
const EPSILON = 1e-4;

/** A flat 2D polygon: x0, y0, x1, y1, … — always convex here. */
export type Polygon = number[];
/** A 2D segment: x1, y1, x2, y2. */
export type Segment = [number, number, number, number];

/** A triangle's plane and a 2D frame in it. */
export type PlaneFrame = {
  origin: [number, number, number];
  u: [number, number, number];
  v: [number, number, number];
  n: [number, number, number];
};

export function planeFrame(p: ArrayLike<number>, i = 0): PlaneFrame | null {
  const o: [number, number, number] = [p[i], p[i + 1], p[i + 2]];
  const e1 = [p[i + 3] - o[0], p[i + 4] - o[1], p[i + 5] - o[2]];
  const e2 = [p[i + 6] - o[0], p[i + 7] - o[1], p[i + 8] - o[2]];
  const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const nl = Math.hypot(n[0], n[1], n[2]);
  const ul = Math.hypot(e1[0], e1[1], e1[2]);
  if (nl < 1e-12 || ul < 1e-12) return null;
  const nn: [number, number, number] = [n[0] / nl, n[1] / nl, n[2] / nl];
  const u: [number, number, number] = [e1[0] / ul, e1[1] / ul, e1[2] / ul];
  const v: [number, number, number] = [
    nn[1] * u[2] - nn[2] * u[1],
    nn[2] * u[0] - nn[0] * u[2],
    nn[0] * u[1] - nn[1] * u[0],
  ];
  return { origin: o, u, v, n: nn };
}

export function to2D(frame: PlaneFrame, x: number, y: number, z: number): [number, number] {
  const dx = x - frame.origin[0], dy = y - frame.origin[1], dz = z - frame.origin[2];
  return [
    dx * frame.u[0] + dy * frame.u[1] + dz * frame.u[2],
    dx * frame.v[0] + dy * frame.v[1] + dz * frame.v[2],
  ];
}

export function to3D(frame: PlaneFrame, s: number, t: number, out: number[]): void {
  out.push(
    frame.origin[0] + s * frame.u[0] + t * frame.v[0],
    frame.origin[1] + s * frame.u[1] + t * frame.v[1],
    frame.origin[2] + s * frame.u[2] + t * frame.v[2],
  );
}

/**
 * Where triangle `q` (at `j`) meets the plane, as a 2D segment, or null. Corners
 * within `tolerance` of the plane are on it, so a wall standing on a slab meets
 * it along its bottom edge. A triangle lying in the plane meets it everywhere,
 * which says nothing about a boundary: null too.
 */
export function planeSegment(
  frame: PlaneFrame,
  q: ArrayLike<number>,
  j: number,
  tolerance = PLANE_TOLERANCE,
): Segment | null {
  const d: number[] = [];
  for (let k = 0; k < 3; k++) {
    const x = q[j + k * 3] - frame.origin[0], y = q[j + k * 3 + 1] - frame.origin[1], z = q[j + k * 3 + 2] - frame.origin[2];
    const dist = x * frame.n[0] + y * frame.n[1] + z * frame.n[2];
    d.push(Math.abs(dist) <= tolerance ? 0 : dist);
  }
  if ((d[0] > 0 && d[1] > 0 && d[2] > 0) || (d[0] < 0 && d[1] < 0 && d[2] < 0)) return null;
  if (d[0] === 0 && d[1] === 0 && d[2] === 0) return null;
  const points: Array<[number, number]> = [];
  const corner = (k: number): [number, number, number] => [q[j + k * 3], q[j + k * 3 + 1], q[j + k * 3 + 2]];
  for (let k = 0; k < 3; k++) {
    if (d[k] === 0) {
      const c = corner(k);
      points.push(to2D(frame, c[0], c[1], c[2]));
    }
    const m = (k + 1) % 3;
    if ((d[k] > 0 && d[m] < 0) || (d[k] < 0 && d[m] > 0)) {
      const a = corner(k), b = corner(m);
      const t = d[k] / (d[k] - d[m]);
      points.push(to2D(frame, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t));
    }
  }
  if (points.length < 2) return null;
  const [p, r] = points;
  if (Math.hypot(r[0] - p[0], r[1] - p[1]) < EPSILON) return null;
  return [p[0], p[1], r[0], r[1]];
}

export function polygonArea(poly: Polygon): number {
  let a = 0;
  for (let i = 0; i < poly.length; i += 2) {
    const j = (i + 2) % poly.length;
    a += poly[i] * poly[j + 1] - poly[j] * poly[i + 1];
  }
  return Math.abs(a) / 2;
}

/** Signed side of point (x, y) from the line through the segment. */
function side(s: Segment, x: number, y: number): number {
  const dx = s[2] - s[0], dy = s[3] - s[1];
  const length = Math.hypot(dx, dy);
  return ((x - s[0]) * dy - (y - s[1]) * dx) / length;
}

/**
 * The convex polygon on each side of the segment's line, or null when the
 * segment itself does not pass through its inside: a wall ending short of a
 * region does not cut it.
 */
export function splitBySegment(poly: Polygon, s: Segment): [Polygon, Polygon] | null {
  // Does the segment reach inside? Clip it to the polygon (Cyrus–Beck).
  const orientation = signedArea(poly) >= 0 ? 1 : -1;
  let t0 = 0, t1 = 1;
  const dx = s[2] - s[0], dy = s[3] - s[1];
  for (let i = 0; i < poly.length; i += 2) {
    const j = (i + 2) % poly.length;
    // Inward normal of edge i → j.
    const nx = -(poly[j + 1] - poly[i + 1]) * orientation, ny = (poly[j] - poly[i]) * orientation;
    const num = (s[0] - poly[i]) * nx + (s[1] - poly[i + 1]) * ny;
    const den = dx * nx + dy * ny;
    if (Math.abs(den) < 1e-15) {
      if (num < 0) return null;
      continue;
    }
    const t = -num / den;
    if (den > 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return null;
  }
  if ((t1 - t0) * Math.hypot(dx, dy) < EPSILON) return null;

  const left: Polygon = [], right: Polygon = [];
  for (let i = 0; i < poly.length; i += 2) {
    const j = (i + 2) % poly.length;
    const a = side(s, poly[i], poly[i + 1]), b = side(s, poly[j], poly[j + 1]);
    if (a <= EPSILON) left.push(poly[i], poly[i + 1]);
    if (a >= -EPSILON) right.push(poly[i], poly[i + 1]);
    if ((a < -EPSILON && b > EPSILON) || (a > EPSILON && b < -EPSILON)) {
      const t = a / (a - b);
      const x = poly[i] + (poly[j] - poly[i]) * t, y = poly[i + 1] + (poly[j + 1] - poly[i + 1]) * t;
      left.push(x, y);
      right.push(x, y);
    }
  }
  if (polygonArea(left) < EPSILON * EPSILON || polygonArea(right) < EPSILON * EPSILON) return null;
  return [left, right];
}

function signedArea(poly: Polygon): number {
  let a = 0;
  for (let i = 0; i < poly.length; i += 2) {
    const j = (i + 2) % poly.length;
    a += poly[i] * poly[j + 1] - poly[j] * poly[i + 1];
  }
  return a / 2;
}

/** `subject` cut to the inside of the convex `clip` (Sutherland–Hodgman). */
export function clipConvex(subject: Polygon, clip: Polygon): Polygon {
  let out = subject;
  const orientation = signedArea(clip) >= 0 ? 1 : -1;
  for (let i = 0; i < clip.length && out.length >= 6; i += 2) {
    const j = (i + 2) % clip.length;
    const ex = clip[j] - clip[i], ey = clip[j + 1] - clip[i + 1];
    const inside = (x: number, y: number) => ((x - clip[i]) * ey - (y - clip[i + 1]) * ex) * -orientation;
    const input = out;
    out = [];
    for (let k = 0; k < input.length; k += 2) {
      const m = (k + 2) % input.length;
      const a = inside(input[k], input[k + 1]), b = inside(input[m], input[m + 1]);
      if (a >= 0) out.push(input[k], input[k + 1]);
      if ((a >= 0) !== (b >= 0)) {
        const t = a / (a - b);
        out.push(input[k] + (input[m] - input[k]) * t, input[k + 1] + (input[m + 1] - input[k + 1]) * t);
      }
    }
  }
  return out.length >= 6 ? out : [];
}

/** Does the segment pass within `margin` of the box? */
function segmentNearBox(s: Segment, box: [number, number, number, number], margin: number): boolean {
  const minX = box[0] - margin, minY = box[1] - margin, maxX = box[2] + margin, maxY = box[3] + margin;
  let t0 = 0, t1 = 1;
  const dx = s[2] - s[0], dy = s[3] - s[1];
  const edges: Array<[number, number]> = [[-dx, s[0] - minX], [dx, maxX - s[0]], [-dy, s[1] - minY], [dy, maxY - s[1]]];
  for (const [p, q] of edges) {
    if (Math.abs(p) < 1e-15) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

/**
 * The patch for one dropped triangle, in its 2D frame: the regions the cutting
 * segments make, kept whole where the visible `pieces` cover them, and the
 * pieces themselves (cut to their region) elsewhere.
 */
export function straightenPatch(
  triangle: Polygon,
  segments: Segment[],
  pieces: Polygon[],
  options: { margin: number; coverage?: number } ,
): Polygon[] {
  if (pieces.length === 0) return [];
  const coverage = options.coverage ?? REGION_COVERAGE;
  const boxes = pieces.map((p) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < p.length; i += 2) {
      minX = Math.min(minX, p[i]); maxX = Math.max(maxX, p[i]);
      minY = Math.min(minY, p[i + 1]); maxY = Math.max(maxY, p[i + 1]);
    }
    return [minX, minY, maxX, maxY] as [number, number, number, number];
  });
  // Only lines near what was seen can bound it.
  const near = segments.filter((s) => boxes.some((box) => segmentNearBox(s, box, options.margin)));

  let regions: Polygon[] = [triangle];
  for (const s of near) {
    const next: Polygon[] = [];
    for (const region of regions) {
      const halves = splitBySegment(region, s);
      if (halves) next.push(...halves);
      else next.push(region);
    }
    regions = next;
  }

  // Each region, and the pieces in it, cut to it.
  const parts = regions.map((region) => {
    const inside: Array<{ piece: number; cut: Polygon }> = [];
    let covered = 0;
    pieces.forEach((piece, index) => {
      const cut = clipConvex(piece, region);
      if (cut.length === 0) return;
      const a = polygonArea(cut);
      if (a < EPSILON * EPSILON) return;
      covered += a;
      inside.push({ piece: index, cut });
    });
    const area = polygonArea(region);
    return { region, inside, whole: area >= EPSILON * EPSILON && covered / area >= coverage };
  });

  // A piece across a kept region's edge was seen for its part inside: the rest
  // of it, over the line, is the step this is here to remove.
  const explained = new Set<number>();
  for (const part of parts) if (part.whole) for (const { piece } of part.inside) explained.add(piece);

  const out: Polygon[] = [];
  for (const part of parts) {
    if (part.whole) out.push(part.region);
    else for (const { piece, cut } of part.inside) if (!explained.has(piece)) out.push(cut);
  }
  return out;
}

/** A convex polygon as triangles (a fan), three corners each, onto `out`. */
export function fanTriangles(poly: Polygon, frame: PlaneFrame, out: number[]): void {
  for (let i = 2; i + 3 < poly.length; i += 2) {
    to3D(frame, poly[0], poly[1], out);
    to3D(frame, poly[i], poly[i + 1], out);
    to3D(frame, poly[i + 2], poly[i + 3], out);
  }
}

/**
 * For each dropped triangle, where every other triangle meets its plane.
 * `triangles` holds every triangle in world space, nine numbers each; the
 * dropped ones are found by index (`dropped[o]`) and skipped against
 * themselves. A grid over the dropped triangles keeps this one pass over the
 * model rather than one per dropped triangle.
 */
export function cuttingSegments(
  triangles: Float64Array,
  dropped: Array<{ index: number; frame: PlaneFrame }>,
  tolerance = PLANE_TOLERANCE,
  cell = 2,
): Segment[][] {
  const result: Segment[][] = dropped.map(() => []);
  const grid = new Map<string, number[]>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const range = (lo: number, hi: number) => [Math.floor(lo / cell), Math.floor(hi / cell)];
  const box = (i: number, pad: number) => {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let k = 0; k < 9; k += 3) {
      minX = Math.min(minX, triangles[i + k]); maxX = Math.max(maxX, triangles[i + k]);
      minY = Math.min(minY, triangles[i + k + 1]); maxY = Math.max(maxY, triangles[i + k + 1]);
      minZ = Math.min(minZ, triangles[i + k + 2]); maxZ = Math.max(maxZ, triangles[i + k + 2]);
    }
    return [minX - pad, minY - pad, minZ - pad, maxX + pad, maxY + pad, maxZ + pad];
  };

  dropped.forEach(({ index }, o) => {
    const b = box(index * 9, tolerance);
    const [x0, x1] = range(b[0], b[3]), [y0, y1] = range(b[1], b[4]), [z0, z1] = range(b[2], b[5]);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
      const k = key(x, y, z);
      const list = grid.get(k);
      if (list) list.push(o);
      else grid.set(k, [o]);
    }
  });
  const self = new Map(dropped.map(({ index }, o) => [index, o]));

  const stamp = new Int32Array(dropped.length).fill(-1);
  const count = triangles.length / 9;
  for (let t = 0; t < count; t++) {
    const b = box(t * 9, 0);
    const [x0, x1] = range(b[0], b[3]), [y0, y1] = range(b[1], b[4]), [z0, z1] = range(b[2], b[5]);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
      const list = grid.get(key(x, y, z));
      if (!list) continue;
      for (const o of list) {
        if (stamp[o] === t || self.get(t) === o) continue;
        stamp[o] = t;
        const segment = planeSegment(dropped[o].frame, triangles, t * 9, tolerance);
        if (segment) result[o].push(segment);
      }
    }
  }
  return result;
}
