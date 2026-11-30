import { describe, expect, it } from "vitest";

import { bisectTriangle } from "../envelope";
import {
  clipConvex,
  cuttingSegments,
  planeFrame,
  planeSegment,
  polygonArea,
  splitBySegment,
  straightenPatch,
  type Polygon,
  type Segment,
} from "../envelope-edges";

const square: Polygon = [0, 0, 4, 0, 4, 4, 0, 4];

describe("planeSegment", () => {
  // The slab top: y = 3 (render frame is Y-up), seen as a triangle.
  const slab = [0, 3, 0, 10, 3, 0, 0, 3, 10];
  const frame = planeFrame(slab)!;

  it("finds where a wall standing on the plane meets it: its bottom edge", () => {
    const wall = [2, 3, 0, 2, 3, 10, 2, 6, 10];
    const s = planeSegment(frame, wall, 0)!;
    expect(s).not.toBeNull();
    expect(Math.hypot(s[2] - s[0], s[3] - s[1])).toBeCloseTo(10, 6);
  });

  it("finds where a face crossing the plane cuts it", () => {
    const wall = [2, 0, 0, 2, 6, 0, 2, 6, 10];
    const s = planeSegment(frame, wall, 0)!;
    expect(Math.hypot(s[2] - s[0], s[3] - s[1])).toBeCloseTo(5, 6);
  });

  it("counts a corner within the tolerance as on the plane", () => {
    expect(planeSegment(frame, [2, 3.03, 0, 2, 3.03, 10, 2, 6, 10], 0)).not.toBeNull();
    expect(planeSegment(frame, [2, 3.2, 0, 2, 3.2, 10, 2, 6, 10], 0)).toBeNull();
  });

  it("ignores faces lying in the plane, and faces clear of it", () => {
    expect(planeSegment(frame, [1, 3, 1, 2, 3, 1, 1, 3, 2], 0)).toBeNull();
    expect(planeSegment(frame, [1, 5, 1, 2, 5, 1, 1, 6, 2], 0)).toBeNull();
  });
});

describe("splitBySegment", () => {
  it("splits a polygon the segment passes through", () => {
    const halves = splitBySegment(square, [1, -1, 1, 5])!;
    expect(halves.map(polygonArea).sort((a, b) => a - b)).toEqual([4, 12]);
  });
  it("leaves alone a polygon the segment stops short of", () => {
    expect(splitBySegment(square, [1, -3, 1, -1])).toBeNull();
    expect(splitBySegment(square, [6, 0, 6, 4])).toBeNull();
  });
  it("leaves alone a polygon the segment only runs along", () => {
    expect(splitBySegment(square, [0, -1, 0, 5])).toBeNull();
  });
});

describe("clipConvex", () => {
  it("keeps the part inside", () => {
    expect(polygonArea(clipConvex([2, 2, 6, 2, 6, 6, 2, 6], square))).toBeCloseTo(4, 9);
    expect(clipConvex([5, 5, 6, 5, 6, 6], square)).toEqual([]);
  });
});

describe("straightenPatch", () => {
  // A slab-top triangle; a façade wall's outer face meets it along x = 2.
  const triangle: Polygon = [0, 0, 20, 0, 0, 20];
  const wallLine: Segment = [2, -5, 2, 25];
  // What the pieces said: seen up to the wall, give or take a step.
  const pieces: Polygon[] = [];
  const flat: number[] = [];
  bisectTriangle([0, 0, 0, 20, 0, 0, 0, 20, 0], 0, 0.25, flat);
  for (let i = 0; i < flat.length; i += 9) {
    const cx = (flat[i] + flat[i + 3] + flat[i + 6]) / 3;
    // Every piece touching x < 2: the overshoot is what makes the steps.
    if (Math.min(flat[i], flat[i + 3], flat[i + 6]) < 2 && cx < 2.2) {
      pieces.push([flat[i], flat[i + 1], flat[i + 3], flat[i + 4], flat[i + 6], flat[i + 7]]);
    }
  }

  it("keeps the region the wall bounds whole, with its edge on the wall's line", () => {
    const out = straightenPatch(triangle, [wallLine], pieces, { margin: 0.25 });
    const area = out.reduce((a, p) => a + polygonArea(p), 0);
    // x from 0 to 2 under the hypotenuse x + y = 20: 2·20 − 2²/2.
    expect(area).toBeCloseTo(38, 6);
    for (const p of out) for (let i = 0; i < p.length; i += 2) expect(p[i]).toBeLessThanOrEqual(2 + 1e-9);
  });

  it("keeps the steps where no line bounds what was seen", () => {
    const out = straightenPatch(triangle, [], pieces, { margin: 0.25 });
    const area = out.reduce((a, p) => a + polygonArea(p), 0);
    expect(area).toBeCloseTo(pieces.reduce((a, p) => a + polygonArea(p), 0), 6);
  });

  it("ignores lines far from anything seen", () => {
    const far: Segment = [15, -5, 15, 25];
    const out = straightenPatch(triangle, [wallLine, far], pieces, { margin: 0.25 });
    expect(out.reduce((a, p) => a + polygonArea(p), 0)).toBeCloseTo(38, 6);
  });
});

describe("cuttingSegments", () => {
  it("finds the wall on the slab and not the slab itself", () => {
    const triangles = Float64Array.from([
      // 0: the slab top, dropped.
      0, 3, 0, 10, 3, 0, 0, 3, 10,
      // 1: a wall on it.
      2, 3, 0, 2, 3, 10, 2, 6, 10,
      // 2: a wall far above it.
      2, 9, 0, 2, 9, 10, 2, 12, 10,
    ]);
    const segments = cuttingSegments(triangles, [{ index: 0, frame: planeFrame(triangles, 0)! }]);
    expect(segments[0]).toHaveLength(1);
  });
});
