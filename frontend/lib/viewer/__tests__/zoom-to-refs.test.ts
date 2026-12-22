import { describe, expect, it, vi } from "vitest";

import { zoomToRefs, type FramingRenderer } from "../zoom-to-refs";

type Vec3 = [number, number, number];
const A = { modelId: "m", expressId: 1 };
const B = { modelId: "m", expressId: 2 };
const C = { modelId: "m", expressId: 3 };

/** Element `n` occupies the unit box at x = n; id 3 has no geometry. */
function fakeRenderer(position: Vec3 = [10, 8, 10], target: Vec3 = [0, 0, 0]) {
  const renderer = {
    boundsOfRefs: vi.fn((refs: Array<{ expressId: number }>) => {
      const drawn = refs.filter((ref) => ref.expressId !== 3);
      if (drawn.length === 0) return null;
      const xs = drawn.map((ref) => ref.expressId);
      return { min: [Math.min(...xs), 0, 0] as Vec3, max: [Math.max(...xs) + 1, 1, 1] as Vec3 };
    }),
    fitToBounds: vi.fn(),
    getCameraState: () => ({ position, target }),
  } satisfies FramingRenderer;
  return renderer;
}

describe("zoomToRefs", () => {
  it("frames the elements from the side the camera already looks from", () => {
    const renderer = fakeRenderer([3, 4, 5], [1, 1, 1]);
    expect(zoomToRefs(renderer, [A, B])).toBe(true);
    expect(renderer.fitToBounds).toHaveBeenCalledWith(
      { min: [1, 0, 0], max: [3, 1, 1] },
      [2, 3, 4],
    );
  });

  it("frames only the shown elements when some are hidden", () => {
    const renderer = fakeRenderer();
    zoomToRefs(renderer, [A, B], (ref) => ref.expressId === 2);
    expect(renderer.fitToBounds.mock.calls[0][0]).toEqual({ min: [2, 0, 0], max: [3, 1, 1] });
  });

  it("still frames hidden elements when none of them is shown", () => {
    const renderer = fakeRenderer();
    expect(zoomToRefs(renderer, [A, B], () => false)).toBe(true);
    expect(renderer.fitToBounds.mock.calls[0][0]).toEqual({ min: [1, 0, 0], max: [3, 1, 1] });
  });

  it("falls back to every element when the shown ones draw nothing", () => {
    const renderer = fakeRenderer();
    zoomToRefs(renderer, [A, C], (ref) => ref.expressId === 3);
    expect(renderer.fitToBounds.mock.calls[0][0]).toEqual({ min: [1, 0, 0], max: [2, 1, 1] });
  });

  it("leaves the camera when nothing has geometry", () => {
    const renderer = fakeRenderer();
    expect(zoomToRefs(renderer, [C])).toBe(false);
    expect(zoomToRefs(renderer, [])).toBe(false);
    expect(renderer.fitToBounds).not.toHaveBeenCalled();
  });

  it("uses the default direction when the camera sits on its target", () => {
    const renderer = fakeRenderer([0, 0, 0], [0, 0, 0]);
    zoomToRefs(renderer, [A]);
    expect(renderer.fitToBounds).toHaveBeenCalledWith({ min: [1, 0, 0], max: [2, 1, 1] }, undefined);
  });
});
