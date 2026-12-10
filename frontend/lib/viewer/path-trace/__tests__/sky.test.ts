import { describe, expect, it } from "vitest";

import { meanAlpha, skyPixels } from "../sky";

const pixel = (pixels: Float32Array, width: number, row: number, column = 0) =>
  Array.from(pixels.slice((row * width + column) * 4, (row * width + column) * 4 + 4));

describe("skyPixels", () => {
  const sky: [number, number, number] = [0.5, 0.6, 0.9];
  const ground: [number, number, number] = [0.3, 0.2, 0.1];

  it("puts the ground at the bottom row and the sky at the top, as three's flipY = false lays them out", () => {
    const pixels = skyPixels(sky, ground, 8, 32);
    expect(pixels).toHaveLength(8 * 32 * 4);
    expect(pixel(pixels, 8, 0)).toEqual([0.3, 0.2, 0.1, 1].map((v) => expect.closeTo(v, 6)));
    const top = pixel(pixels, 8, 31);
    // Near the zenith: the sky's own colour, never brighter.
    expect(top[2]).toBeCloseTo(0.9, 2);
    expect(top[2]).toBeLessThanOrEqual(0.9);
  });

  it("is the same in every column (the sky has no direction of its own)", () => {
    const pixels = skyPixels(sky, ground, 16, 16);
    for (let row = 0; row < 16; row += 1) {
      expect(pixel(pixels, 16, row, 15)).toEqual(pixel(pixels, 16, row, 0));
    }
  });

  it("blends across the horizon rather than cutting", () => {
    const pixels = skyPixels(sky, ground, 1, 32);
    const below = pixel(pixels, 1, 15)[2];
    const above = pixel(pixels, 1, 16)[2];
    expect(below).toBeGreaterThan(ground[2]);
    expect(above).toBeLessThan(sky[2]);
  });
});

describe("meanAlpha", () => {
  it("averages every fourth value of RGBA colours", () => {
    expect(meanAlpha([1, 1, 1, 0.2, 0, 0, 0, 0.4])).toBeCloseTo(0.3);
  });

  it("is opaque with no colours", () => {
    expect(meanAlpha([])).toBe(1);
  });
});
