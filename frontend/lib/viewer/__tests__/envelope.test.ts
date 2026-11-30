import { describe, expect, it } from "vitest";

import { expandVisibleTriangles, mergeMeshes, visibleIndices } from "../batching";
import { bisectTriangle, closingRadius, fibonacciDirections, MAX_CLOSING_RADIUS } from "../envelope";
import type { MeshView } from "@/lib/ifc/types";

function quad(expressId: number): MeshView {
  return {
    expressId,
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    color: [1, 1, 1, 1],
    origin: [expressId * 10, 0, 0],
  };
}

describe("fibonacciDirections", () => {
  it("gives unit vectors spread over both hemispheres", () => {
    const dirs = fibonacciDirections(96);
    expect(dirs).toHaveLength(96);
    for (const d of dirs) expect(d.length()).toBeCloseTo(1, 6);
    expect(dirs.filter((d) => d.y > 0)).toHaveLength(48);
    // Evenly spread: the mean direction is near zero.
    const sum = dirs.reduce((a, d) => a.add(d), dirs[0].clone().multiplyScalar(0));
    expect(sum.length() / dirs.length).toBeLessThan(0.02);
  });
});

describe("closingRadius", () => {
  it("is 0 when every opening stays open", () => {
    expect(closingRadius(0, 10)).toBe(0);
  });
  it("covers the opening width with a 2r + 1 square", () => {
    expect(closingRadius(1.5, 10)).toBe(8);
    expect(2 * closingRadius(1.5, 10) + 1).toBeGreaterThan(15);
  });
  it("is at least one pixel and at most the cap", () => {
    expect(closingRadius(0.01, 1)).toBe(1);
    expect(closingRadius(1000, 100)).toBe(MAX_CLOSING_RADIUS);
  });
});

describe("expandVisibleTriangles", () => {
  it("lays out visible triangles unindexed and numbers them among all triangles", () => {
    const merged = mergeMeshes([quad(1), quad(2)]);
    const { positions, triangles } = expandVisibleTriangles(
      merged.positions,
      merged.indices,
      merged.entityIds,
      (id) => id === 2,
    );
    expect(Array.from(triangles)).toEqual([2, 3]);
    expect(positions).toHaveLength(2 * 9);
    // First corner of triangle 2 is the second quad's first vertex, origin baked in.
    const v = merged.indices[6] * 3;
    expect(Array.from(positions.slice(0, 3))).toEqual(Array.from(merged.positions.slice(v, v + 3)));
  });
});

describe("visibleIndices with a triangle mask", () => {
  it("drops masked triangles of visible entities", () => {
    const merged = mergeMeshes([quad(1), quad(2)]);
    const mask = new Uint8Array([1, 0, 0, 1]);
    const kept = visibleIndices(merged.indices, merged.entityIds, () => true, mask);
    expect(Array.from(kept)).toEqual([
      ...Array.from(merged.indices.slice(0, 3)),
      ...Array.from(merged.indices.slice(9, 12)),
    ]);
  });
  it("still drops hidden entities", () => {
    const merged = mergeMeshes([quad(1), quad(2)]);
    const kept = visibleIndices(merged.indices, merged.entityIds, (id) => id === 1, new Uint8Array([1, 1, 1, 1]));
    expect(kept).toHaveLength(6);
  });
});

describe("bisectTriangle", () => {
  const area = (p: number[], i: number) => {
    const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2];
    const vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
    return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  };
  const longest = (p: number[], i: number) => {
    const d = (a: number, b: number) => Math.hypot(p[i + a] - p[i + b], p[i + a + 1] - p[i + b + 1], p[i + a + 2] - p[i + b + 2]);
    return Math.max(d(0, 3), d(3, 6), d(6, 0));
  };

  it("leaves a triangle already small enough alone", () => {
    const out: number[] = [];
    bisectTriangle([0, 0, 0, 1, 0, 0, 0, 1, 0], 0, 2, out);
    expect(out).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  it("cuts until every edge is short enough, covering the same area in the same plane", () => {
    // A 30 m × 20 m slab-top triangle, in the XZ plane at y = 3.
    const big = [0, 3, 0, 30, 3, 0, 0, 3, 20];
    const out: number[] = [];
    bisectTriangle(big, 0, 2, out);
    expect(out.length % 9).toBe(0);
    let total = 0;
    for (let i = 0; i < out.length; i += 9) {
      expect(longest(out, i)).toBeLessThanOrEqual(2 + 1e-9);
      total += area(out, i);
      for (let k = 1; k < 9; k += 3) expect(out[i + k]).toBe(3);
    }
    expect(total).toBeCloseTo(area(big, 0), 6);
  });

  it("keeps a sliver thin rather than splintering it", () => {
    const out: number[] = [];
    bisectTriangle([0, 0, 0, 16, 0, 0, 0, 0, 0.3], 0, 2, out);
    // Cutting it into four, four times over, would make 256 splinters.
    expect(out.length / 9).toBeLessThan(100);
    for (let i = 0; i < out.length; i += 9) expect(longest(out, i)).toBeLessThanOrEqual(2 + 1e-9);
  });
});
