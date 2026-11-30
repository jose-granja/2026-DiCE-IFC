import { describe, expect, it } from "vitest";

import { mergeGroup, simplifyCoplanar, soupArea } from "../envelope-simplify";

/** Triangles in the plane y = 3 (a slab top, render frame), from 2D corners (x, z). */
function flat(...tris: number[][]): Float64Array {
  const out: number[] = [];
  for (const t of tris) for (let i = 0; i < 6; i += 2) out.push(t[i], 3, t[i + 1]);
  return Float64Array.from(out);
}
const all = (p: Float64Array) => Array.from({ length: p.length / 9 }, (_, i) => i);

/** Is (x, z) inside any of the triangles? */
function covers(p: Float64Array, x: number, z: number): boolean {
  for (let i = 0; i < p.length; i += 9) {
    const [ax, az, bx, bz, cx, cz] = [p[i], p[i + 2], p[i + 3], p[i + 5], p[i + 6], p[i + 8]];
    const d1 = (x - bx) * (az - bz) - (ax - bx) * (z - bz);
    const d2 = (x - cx) * (bz - cz) - (bx - cx) * (z - cz);
    const d3 = (x - ax) * (cz - az) - (cx - ax) * (z - az);
    const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
    if (!(neg && pos)) return true;
  }
  return false;
}

describe("mergeGroup", () => {
  it("makes a rectangle of many triangles two", () => {
    // 4 × 1, as four unit squares of two triangles each.
    const tris: number[][] = [];
    for (let x = 0; x < 4; x++) tris.push([x, 0, x + 1, 0, x + 1, 1], [x, 0, x + 1, 1, x, 1]);
    const input = flat(...tris);
    const out = mergeGroup(input, all(input))!;
    expect(out.length / 9).toBe(2);
    expect(soupArea(out)).toBeCloseTo(4, 9);
  });

  it("does not care which way each triangle winds", () => {
    const input = flat([0, 0, 1, 0, 1, 1], [0, 0, 0, 1, 1, 1], [1, 0, 2, 0, 2, 1], [1, 0, 2, 1, 1, 1]);
    const out = mergeGroup(input, all(input))!;
    expect(out.length / 9).toBe(2);
    expect(soupArea(out)).toBeCloseTo(2, 9);
  });

  it("merges across a T-junction", () => {
    // Left square in three triangles with a corner at (1, 0.5); the right square does not have it.
    const input = flat(
      [0, 0, 1, 0, 1, 0.5], [0, 0, 1, 0.5, 0, 1], [0, 1, 1, 0.5, 1, 1],
      [1, 0, 2, 0, 2, 1], [1, 0, 2, 1, 1, 1],
    );
    const out = mergeGroup(input, all(input))!;
    expect(out.length / 9).toBe(2);
    expect(soupArea(out)).toBeCloseTo(2, 9);
  });

  it("keeps a hole a hole", () => {
    // A 3 × 3 square without its middle cell, from eight cells of two triangles.
    const tris: number[][] = [];
    for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) {
      if (x === 1 && z === 1) continue;
      tris.push([x, z, x + 1, z, x + 1, z + 1], [x, z, x + 1, z + 1, x, z + 1]);
    }
    const input = flat(...tris);
    const out = mergeGroup(input, all(input))!;
    expect(out.length / 9).toBeLessThan(16);
    expect(soupArea(out)).toBeCloseTo(8, 9);
    expect(covers(out, 1.5, 1.5)).toBe(false);
    expect(covers(out, 0.5, 0.5)).toBe(true);
  });

  it("keeps two pieces touching at a corner apart", () => {
    const input = flat([0, 0, 1, 0, 1, 1], [0, 0, 1, 1, 0, 1], [1, 1, 2, 1, 2, 2], [1, 1, 2, 2, 1, 2]);
    const out = mergeGroup(input, all(input));
    if (out) {
      expect(soupArea(out)).toBeCloseTo(2, 9);
      expect(covers(out, 1.5, 0.5)).toBe(false);
    }
  });

  it("gives up on overlapping triangles rather than guess", () => {
    const input = flat([0, 0, 2, 0, 2, 2], [0, 0, 2, 2, 0, 2], [1, 1, 3, 1, 3, 3]);
    expect(mergeGroup(input, all(input))).toBeNull();
  });

  it("puts every corner back where it was", () => {
    const tris: number[][] = [];
    for (let x = 0; x < 3; x++) tris.push([x, 0, x + 1, 0, x + 1, 1], [x, 0, x + 1, 1, x, 1]);
    const input = flat(...tris);
    const out = mergeGroup(input, all(input))!;
    const corners = new Set<string>();
    for (let i = 0; i < input.length; i += 3) corners.add(`${input[i]},${input[i + 1]},${input[i + 2]}`);
    for (let i = 0; i < out.length; i += 3) expect(corners.has(`${out[i]},${out[i + 1]},${out[i + 2]}`)).toBe(true);
  });
});

describe("simplifyCoplanar", () => {
  it("merges only within one key and one plane", () => {
    const tris: number[][] = [];
    for (let x = 0; x < 4; x++) tris.push([x, 0, x + 1, 0, x + 1, 1], [x, 0, x + 1, 1, x, 1]);
    const slab = flat(...tris);
    // The same rectangle again one metre up: another plane.
    const above = slab.map((v, i) => (i % 3 === 1 ? v + 1 : v));
    const positions = Float64Array.from([...slab, ...slab.map((v) => v), ...above]);
    // Keys: 1 for the first slab, 2 for its copy (another element or colour), 1 for the one above.
    const groupOf = [...Array(8).fill(1), ...Array(8).fill(2), ...Array(8).fill(1)];
    const { removed, added } = simplifyCoplanar(positions, groupOf);
    expect(removed.every((r) => r === 1)).toBe(true);
    expect(added).toHaveLength(3);
    for (const a of added) expect(a.positions.length / 9).toBe(2);
  });

  it("leaves a group alone when merging would not save a triangle", () => {
    const input = flat([0, 0, 1, 0, 1, 1], [0, 0, 1, 1, 0, 1]);
    const { removed, added } = simplifyCoplanar(input, [1, 1]);
    expect(added).toHaveLength(0);
    expect(removed.every((r) => r === 0)).toBe(true);
  });
});
