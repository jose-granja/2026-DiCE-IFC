/**
 * Fewer triangles for the same surface: merge coplanar neighbours.
 *
 * The envelope keeps the IFC's own triangles, and its patches are cut into
 * pieces and regions, so a flat face is often many triangles that one or two
 * would cover. Triangles of one element, in one plane and one colour, are a
 * **group**; a group's outline is traced, the corners that lie on a straight
 * stretch of it are dropped, and what is left is triangulated again (earcut,
 * holes and all).
 *
 * The surface does not move: every corner of the result is a corner of the
 * input, in its own 3D position. A group is replaced only when that is
 * provably the same area with fewer triangles; anything the tracing cannot
 * account for — overlapping triangles, an outline that does not close, a
 * corner touching itself in a way it cannot follow — keeps its triangles.
 *
 * Outlines are traced from edges, so a corner of one triangle lying on the
 * edge of its neighbour (a T-junction, which the patches are full of) first
 * splits that edge: otherwise the shared stretch would not cancel.
 */

import { ShapeUtils, Vector2 } from "three";

import { planeFrame, polygonArea, to2D, type PlaneFrame } from "./envelope-edges";

/** Planes within this angle (radians, roughly) and this distance (metres) are one. */
const NORMAL_TOLERANCE = 1e-3;
const OFFSET_TOLERANCE = 1e-3;
/**
 * Corners closer than this are one corner, and a corner this close to a line
 * is on it, in metres: 0.1 mm. The patches' corners went through float32, which
 * near a building's origin is good to a few micrometres, not better.
 */
const WELD = 1e-4;
const COLLINEAR = 1e-4;

export type SimplifyResult = {
  /** Per input triangle, 1 when it is replaced. */
  removed: Uint8Array;
  /** The replacements: each group's new triangles, and one input triangle of it to take colour and owner from. */
  added: Array<{ representative: number; positions: Float64Array }>;
};

/**
 * `positions`: nine numbers per triangle, world space. `groupOf`: per triangle,
 * which element and colour it is — triangles are only merged with the same key.
 */
export function simplifyCoplanar(positions: Float64Array, groupOf: ArrayLike<number>): SimplifyResult {
  const count = positions.length / 9;
  const removed = new Uint8Array(count);
  const added: SimplifyResult["added"] = [];

  // Element and colour, then plane.
  const groups = new Map<string, number[]>();
  for (let t = 0; t < count; t++) {
    const frame = planeFrame(positions, t * 9);
    if (!frame) continue;
    // The same plane whichever way the triangle winds.
    let [nx, ny, nz] = frame.n;
    if (nx < -1e-9 || (Math.abs(nx) <= 1e-9 && (ny < -1e-9 || (Math.abs(ny) <= 1e-9 && nz < 0)))) {
      nx = -nx; ny = -ny; nz = -nz;
    }
    const d = nx * frame.origin[0] + ny * frame.origin[1] + nz * frame.origin[2];
    const key = [
      groupOf[t],
      Math.round(nx / NORMAL_TOLERANCE),
      Math.round(ny / NORMAL_TOLERANCE),
      Math.round(nz / NORMAL_TOLERANCE),
      Math.round(d / OFFSET_TOLERANCE),
    ].join(",");
    const list = groups.get(key);
    if (list) list.push(t);
    else groups.set(key, [t]);
  }

  for (const triangles of groups.values()) {
    if (triangles.length < 2) continue;
    const merged = mergeGroup(positions, triangles);
    if (!merged || merged.length / 9 >= triangles.length) continue;
    for (const t of triangles) removed[t] = 1;
    added.push({ representative: triangles[0], positions: merged });
  }
  return { removed, added };
}

/** One group's triangles merged, or null when it cannot be done safely. */
export function mergeGroup(positions: Float64Array, triangles: number[]): Float64Array | null {
  const frame: PlaneFrame | null = planeFrame(positions, triangles[0] * 9);
  if (!frame) return null;

  // Welded corners: 2D for the tracing, 3D kept to put them back exactly.
  const points2: number[] = [];
  const points3: number[] = [];
  const weld = new Map<string, number[]>();
  const corner = (i: number) => {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const cx = Math.floor(x / WELD), cy = Math.floor(y / WELD), cz = Math.floor(z / WELD);
    // The neighbouring cells too: two corners a hair apart can fall either side of a cell's edge.
    for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) for (let oz = -1; oz <= 1; oz++) {
      for (const n of weld.get(`${cx + ox},${cy + oy},${cz + oz}`) ?? []) {
        if (Math.hypot(points3[n * 3] - x, points3[n * 3 + 1] - y, points3[n * 3 + 2] - z) <= WELD) return n;
      }
    }
    const n = points3.length / 3;
    const key = `${cx},${cy},${cz}`;
    const list = weld.get(key);
    if (list) list.push(n);
    else weld.set(key, [n]);
    points3.push(x, y, z);
    points2.push(...to2D(frame, x, y, z));
    return n;
  };

  // Each triangle counter-clockwise in the plane; identical ones once.
  const faces: Array<[number, number, number]> = [];
  const seen = new Set<string>();
  let inputArea = 0;
  for (const t of triangles) {
    const a = corner(t * 9);
    let b = corner(t * 9 + 3), c = corner(t * 9 + 6);
    if (a === b || b === c || c === a) continue;
    const area = cross(points2, a, b, c) / 2;
    if (Math.abs(area) < 1e-12) continue;
    if (area < 0) [b, c] = [c, b];
    const id = [a, b, c].sort((p, q) => p - q).join(",");
    if (seen.has(id)) continue;
    seen.add(id);
    faces.push([a, b, c]);
    inputArea += Math.abs(area);
  }
  if (faces.length < 2) return null;

  // Edges split where another corner lies on them (T-junctions).
  const directed = new Map<string, number>();
  const pointCount = points2.length / 2;
  const grid = new PointGrid(points2, pointCount);
  for (const [a, b, c] of faces) {
    for (const [p, q] of [[a, b], [b, c], [c, a]] as const) {
      const on = grid.onSegment(p, q);
      let from = p;
      for (const via of [...on, q]) {
        const key = `${from}>${via}`;
        directed.set(key, (directed.get(key) ?? 0) + 1);
        from = via;
      }
    }
  }
  // Shared edges cancel; what is left is the outline.
  const outgoing = new Map<number, number[]>();
  let boundaryEdges = 0;
  for (const [key, n] of directed) {
    const [p, q] = key.split(">").map(Number);
    const reverse = directed.get(`${q}>${p}`) ?? 0;
    const left = n - reverse;
    if (left < 0) continue;
    // Twice the same way means overlap: not something an outline can say.
    if (left > 1) return null;
    if (left === 1) {
      const list = outgoing.get(p);
      if (list) list.push(q);
      else outgoing.set(p, [q]);
      boundaryEdges += 1;
    }
  }

  // Walk the outline into loops. Where several continue from one corner (two
  // loops touching there), turn as sharply left as possible: the face stays on
  // the left all the way round.
  const loops: number[][] = [];
  let used = 0;
  for (const [start, list] of outgoing) {
    while (list.length > 0) {
      const loop = [start];
      let previous = start;
      let current = list.pop()!;
      used += 1;
      while (current !== start) {
        loop.push(current);
        const next = outgoing.get(current);
        if (!next || next.length === 0) return null;
        let pick = 0;
        if (next.length > 1) {
          let best = Infinity;
          next.forEach((candidate, k) => {
            const turn = turnAngle(points2, previous, current, candidate);
            if (turn < best) {
              best = turn;
              pick = k;
            }
          });
        }
        previous = current;
        current = next.splice(pick, 1)[0];
        used += 1;
        if (loop.length > boundaryEdges) return null;
      }
      loops.push(loop);
    }
  }
  if (used !== boundaryEdges) return null;
  // Outlines that cross are triangles overlapping: no outline describes that.
  if (outlinesCross(points2, loops)) return null;

  // Corners on a straight stretch go: that is where the triangles were saved.
  const cleaned = loops
    .map((loop) => dropCollinear(points2, loop))
    .filter((loop) => loop.length >= 3);
  const outers: Array<{ loop: number[]; area: number; holes: number[][] }> = [];
  const holes: number[][] = [];
  for (const loop of cleaned) {
    const area = signedArea(points2, loop);
    if (area > 0) outers.push({ loop, area, holes: [] });
    else if (area < 0) holes.push(loop);
  }
  if (outers.length === 0) return null;
  // A hole belongs to the smallest outline around it.
  for (const hole of holes) {
    const probe = insidePoint(points2, hole);
    const owner = outers
      .filter((o) => pointInLoop(points2, o.loop, probe[0], probe[1]))
      .sort((a, b) => a.area - b.area)[0];
    if (!owner) return null;
    owner.holes.push(hole);
  }

  // An outline inside another, not in one of its holes, is overlap too.
  for (const a of outers) {
    const probe = insidePoint(points2, a.loop);
    for (const b of outers) {
      if (a === b || !pointInLoop(points2, b.loop, probe[0], probe[1])) continue;
      if (!b.holes.some((h) => pointInLoop(points2, h, probe[0], probe[1]))) return null;
    }
  }

  const out: number[] = [];
  let outputArea = 0;
  for (const { loop, holes: own } of outers) {
    const contour = loop.map((p) => new Vector2(points2[p * 2], points2[p * 2 + 1]));
    const holeShapes = own.map((h) => h.map((p) => new Vector2(points2[p * 2], points2[p * 2 + 1])));
    const ids = [loop, ...own].flat();
    const tris = ShapeUtils.triangulateShape(contour, holeShapes);
    for (const [i, j, k] of tris) {
      const a = ids[i], b = ids[j], c = ids[k];
      outputArea += Math.abs(cross(points2, a, b, c)) / 2;
      for (const p of [a, b, c]) out.push(points3[p * 3], points3[p * 3 + 1], points3[p * 3 + 2]);
    }
  }
  // The same surface, or nothing.
  // Dropping corners within 0.1 mm of a line moves area by at most that much along it.
  if (Math.abs(outputArea - inputArea) > 1e-5 * Math.max(1, inputArea)) return null;
  return Float64Array.from(out);
}

function cross(p: number[], a: number, b: number, c: number): number {
  return (p[b * 2] - p[a * 2]) * (p[c * 2 + 1] - p[a * 2 + 1]) - (p[b * 2 + 1] - p[a * 2 + 1]) * (p[c * 2] - p[a * 2]);
}

function signedArea(p: number[], loop: number[]): number {
  let a = 0;
  for (let i = 0; i < loop.length; i++) {
    const j = loop[(i + 1) % loop.length];
    a += p[loop[i] * 2] * p[j * 2 + 1] - p[j * 2] * p[loop[i] * 2 + 1];
  }
  return a / 2;
}

/** Clockwise turn from a→b to b→c, 0 to 2π: the smallest is the sharpest left. */
function turnAngle(p: number[], a: number, b: number, c: number): number {
  const inAngle = Math.atan2(p[b * 2 + 1] - p[a * 2 + 1], p[b * 2] - p[a * 2]);
  const outAngle = Math.atan2(p[c * 2 + 1] - p[b * 2 + 1], p[c * 2] - p[b * 2]);
  let turn = inAngle - outAngle + Math.PI;
  while (turn < 0) turn += 2 * Math.PI;
  while (turn >= 2 * Math.PI) turn -= 2 * Math.PI;
  return turn;
}

function dropCollinear(p: number[], loop: number[]): number[] {
  let current = loop;
  let changed = true;
  while (changed && current.length > 3) {
    changed = false;
    const next: number[] = [];
    for (let i = 0; i < current.length; i++) {
      const a = current[(i - 1 + current.length) % current.length], b = current[i], c = current[(i + 1) % current.length];
      const ax = p[b * 2] - p[a * 2], ay = p[b * 2 + 1] - p[a * 2 + 1];
      const bx = p[c * 2] - p[b * 2], by = p[c * 2 + 1] - p[b * 2 + 1];
      const length = Math.hypot(p[c * 2] - p[a * 2], p[c * 2 + 1] - p[a * 2 + 1]);
      const off = length > 0 ? Math.abs(ax * by - ay * bx) / length : Infinity;
      // Straight on, not doubling back.
      if (off < COLLINEAR && ax * bx + ay * by > 0) {
        changed = true;
        continue;
      }
      next.push(b);
    }
    current = next;
  }
  return current;
}

/** Do any two outline edges cross, other than at a shared corner? Sorted by x, so only overlapping spans are compared. */
function outlinesCross(p: number[], loops: number[][]): boolean {
  const edges: Array<[number, number, number, number]> = [];
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i], b = loop[(i + 1) % loop.length];
      edges.push([a, b, Math.min(p[a * 2], p[b * 2]), Math.max(p[a * 2], p[b * 2])]);
    }
  }
  edges.sort((e, f) => e[2] - f[2]);
  for (let i = 0; i < edges.length; i++) {
    const [a, b, , maxX] = edges[i];
    for (let j = i + 1; j < edges.length && edges[j][2] <= maxX; j++) {
      const [c, d] = edges[j];
      if (a === c || a === d || b === c || b === d) continue;
      const d1 = cross(p, a, b, c), d2 = cross(p, a, b, d), d3 = cross(p, c, d, a), d4 = cross(p, c, d, b);
      if (((d1 > 1e-12 && d2 < -1e-12) || (d1 < -1e-12 && d2 > 1e-12)) &&
          ((d3 > 1e-12 && d4 < -1e-12) || (d3 < -1e-12 && d4 > 1e-12))) return true;
    }
  }
  return false;
}

/** A point just inside a clockwise hole's surroundings: left of its first edge, which is outside the hole. */
function insidePoint(p: number[], hole: number[]): [number, number] {
  const a = hole[0], b = hole[1];
  const mx = (p[a * 2] + p[b * 2]) / 2, my = (p[a * 2 + 1] + p[b * 2 + 1]) / 2;
  const dx = p[b * 2] - p[a * 2], dy = p[b * 2 + 1] - p[a * 2 + 1];
  const length = Math.hypot(dx, dy) || 1;
  // Left of a→b. A hole runs clockwise, so its left is the face around it.
  return [mx - (dy / length) * 1e-4, my + (dx / length) * 1e-4];
}

function pointInLoop(p: number[], loop: number[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const xi = p[loop[i] * 2], yi = p[loop[i] * 2 + 1], xj = p[loop[j] * 2], yj = p[loop[j] * 2 + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Corners in a grid, to find the ones lying on an edge without testing them all. */
class PointGrid {
  private cells = new Map<string, number[]>();
  private size: number;
  constructor(private p: number[], count: number) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < count; i++) {
      minX = Math.min(minX, p[i * 2]); maxX = Math.max(maxX, p[i * 2]);
      minY = Math.min(minY, p[i * 2 + 1]); maxY = Math.max(maxY, p[i * 2 + 1]);
    }
    // About one corner a cell.
    this.size = Math.max(1e-3, Math.sqrt(((maxX - minX) * (maxY - minY)) / Math.max(1, count)) || 1);
    for (let i = 0; i < count; i++) {
      const key = this.key(p[i * 2], p[i * 2 + 1]);
      const list = this.cells.get(key);
      if (list) list.push(i);
      else this.cells.set(key, [i]);
    }
  }
  private key(x: number, y: number) {
    return `${Math.floor(x / this.size)},${Math.floor(y / this.size)}`;
  }
  /** Corners strictly inside segment a→b, in order from a. */
  onSegment(a: number, b: number): number[] {
    const p = this.p;
    const ax = p[a * 2], ay = p[a * 2 + 1], bx = p[b * 2], by = p[b * 2 + 1];
    const dx = bx - ax, dy = by - ay;
    const length2 = dx * dx + dy * dy;
    if (length2 === 0) return [];
    const x0 = Math.floor(Math.min(ax, bx) / this.size), x1 = Math.floor(Math.max(ax, bx) / this.size);
    const y0 = Math.floor(Math.min(ay, by) / this.size), y1 = Math.floor(Math.max(ay, by) / this.size);
    const found: Array<[number, number]> = [];
    // A long edge in a fine grid: walk it rather than its whole box.
    const steps = Math.max(x1 - x0, y1 - y0) + 1;
    const visited = new Set<string>();
    const visit = (cx: number, cy: number) => {
      const key = `${cx},${cy}`;
      if (visited.has(key)) return;
      visited.add(key);
      for (const i of this.cells.get(key) ?? []) {
        if (i === a || i === b) continue;
        const t = ((p[i * 2] - ax) * dx + (p[i * 2 + 1] - ay) * dy) / length2;
        if (t <= 1e-9 || t >= 1 - 1e-9) continue;
        const off = Math.abs((p[i * 2] - ax) * dy - (p[i * 2 + 1] - ay) * dx) / Math.sqrt(length2);
        if (off < COLLINEAR) found.push([t, i]);
      }
    };
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = Math.floor((ax + dx * t) / this.size), cy = Math.floor((ay + dy * t) / this.size);
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) visit(cx + ox, cy + oy);
    }
    return found.sort((u, v) => u[0] - v[0]).map(([, i]) => i);
  }
}

/** Total area of a triangle soup, for reports and tests. */
export function soupArea(positions: ArrayLike<number>): number {
  let total = 0;
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const frame = planeFrame(positions, i);
    if (!frame) continue;
    total += polygonArea([
      ...to2D(frame, positions[i], positions[i + 1], positions[i + 2]),
      ...to2D(frame, positions[i + 3], positions[i + 4], positions[i + 5]),
      ...to2D(frame, positions[i + 6], positions[i + 7], positions[i + 8]),
    ]);
  }
  return total;
}
