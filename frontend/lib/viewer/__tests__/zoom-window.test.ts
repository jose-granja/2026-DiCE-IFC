import { describe, expect, it } from "vitest";
import { MIN_WINDOW_PX, windowCameraPosition, zoomWindow } from "../zoom-window";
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
