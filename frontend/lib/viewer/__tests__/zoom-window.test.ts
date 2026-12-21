import { describe, expect, it } from "vitest";
import { Matrix4, PerspectiveCamera } from "three";
import { MIN_WINDOW_PX, nearestVertexInWindow, windowCameraPosition, zoomWindow } from "../zoom-window";
import type { Vec3 } from "@/lib/ifc/types";

const close = (actual: Vec3 | null, expected: Vec3) => {
  expect(actual).not.toBeNull();
  actual!.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 9));
};

describe("zoomWindow", () => {
  it("takes the rectangle's middle and the larger share of the view", () => {
    // A quarter of the width, a tenth of the height, in the top-left corner.
    const zoom = zoomWindow({ x: 0, y: 0 }, { x: 200, y: 60 }, 800, 600)!;
    expect(zoom.centrePx).toEqual({ x: 100, y: 30 });
    expect(zoom.centre.x).toBeCloseTo(-0.75);
    expect(zoom.centre.y).toBeCloseTo(0.9);
    expect(zoom.factor).toBeCloseTo(0.25);
    expect(zoom.bounds.left).toBeCloseTo(-1);
    expect(zoom.bounds.right).toBeCloseTo(-0.5);
    expect(zoom.bounds.top).toBeCloseTo(1);
    expect(zoom.bounds.bottom).toBeCloseTo(0.8);
  });

  it("reads a drag in any direction alike", () => {
    expect(zoomWindow({ x: 500, y: 400 }, { x: 300, y: 100 }, 800, 600)).toEqual(
      zoomWindow({ x: 300, y: 100 }, { x: 500, y: 400 }, 800, 600),
    );
  });

  it("counts only the part inside the view", () => {
    const zoom = zoomWindow({ x: -400, y: -400 }, { x: 400, y: 300 }, 800, 600)!;
    expect(zoom.centrePx).toEqual({ x: 200, y: 150 });
    expect(zoom.factor).toBeCloseTo(0.5);
  });

  it("is a click, not a window, below the smallest drag", () => {
    expect(zoomWindow({ x: 10, y: 10 }, { x: 10 + MIN_WINDOW_PX - 1, y: 200 }, 800, 600)).toBeNull();
    expect(zoomWindow({ x: 10, y: 10 }, { x: 200, y: 10 + MIN_WINDOW_PX - 1 }, 800, 600)).toBeNull();
    expect(zoomWindow({ x: 0, y: 0 }, { x: 100, y: 100 }, 0, 600)).toBeNull();
  });
});

describe("windowCameraPosition", () => {
  const forward: Vec3 = [0, 0, -1];

  it("puts the point straight ahead, at its depth times the factor", () => {
    // A point 10 m ahead and 3 m to the right; a quarter of the view.
    close(windowCameraPosition([0, 0, 0], forward, [3, 0, -10], 0.25, 0.1), [3, 0, -7.5]);
  });

  it("keeps the camera's direction: only its position moves", () => {
    const down: Vec3 = [0, -Math.SQRT1_2, -Math.SQRT1_2];
    const point: Vec3 = [0, -10, -10];
    const next = windowCameraPosition([0, 0, 0], down, point, 0.5, 0.1)!;
    const toPoint = point.map((value, i) => value - next[i]);
    const length = Math.hypot(...toPoint);
    toPoint.forEach((value, i) => expect(value / length).toBeCloseTo(down[i]));
    expect(length).toBeCloseTo(Math.hypot(10, 10) * 0.5);
  });

  it("stops short of the near plane", () => {
    close(windowCameraPosition([0, 0, 0], forward, [0, 0, -1], 0.001, 0.2), [0, 0, -0.8]);
  });

  it("refuses a point behind the camera", () => {
    expect(windowCameraPosition([0, 0, 0], forward, [0, 0, 5], 0.5, 0.1)).toBeNull();
  });
});

describe("nearestVertexInWindow", () => {
  // At the origin, looking down −z; a square view.
  const camera = new PerspectiveCamera(90, 1, 0.01, 1000);
  camera.updateMatrixWorld();
  const toClip = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
  const window = { left: -0.5, right: 0.5, bottom: -0.5, top: 0.5 };
  const centre = { x: 0, y: 0 };
  // Projected x and y are x/−z and y/−z (90° field of view).
  const positions = [
    3, 0, -10, //   0: x = 0.3, in
    40, 0, -50, //  1: x = 0.8, outside
    0, 1, -500, //  2: y = 0.002, nearest the middle
    0, 0, 10, //    3: behind the camera
    -1, -1, -5, //  4: (−0.2, −0.2), in
  ];

  it("takes the vertex inside the window nearest its middle, whatever its depth", () => {
    expect(nearestVertexInWindow(positions, null, 0, 5, toClip, window, centre)?.vertex).toBe(2);
  });

  it("reads only what the index draws", () => {
    expect(nearestVertexInWindow(positions, [1, 4, 0], 0, 3, toClip, window, centre)?.vertex).toBe(4);
    expect(nearestVertexInWindow(positions, [2, 1, 4, 0], 1, 1, toClip, window, centre)).toBeNull();
  });

  it("passes over a vertex behind the camera, and one not accepted", () => {
    expect(nearestVertexInWindow(positions, [3, 1], 0, 2, toClip, window, centre)).toBeNull();
    expect(nearestVertexInWindow(positions, null, 0, 5, toClip, window, centre, (v) => v !== 2)?.vertex).toBe(4);
  });
});
