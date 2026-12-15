import { describe, expect, it } from "vitest";

import { boxUvs, groupTriangles, OWN_TEXTURE_LAYER, reliefPixels, tintColours } from "../textured";

describe("boxUvs", () => {
  it("projects as the viewer's shader: X → (z, −y), Y → (x, z), Z → (x, −y)", () => {
    // Three triangles, each with its own vertices: a wall facing X, a floor, a wall facing Z.
    const positions = new Float32Array([
      2, 1, 3, 2, 4, 3, 2, 1, 5, // x = 2
      1, 0, 2, 3, 0, 2, 1, 0, 6, // y = 0
      1, 1, 7, 3, 1, 7, 1, 4, 7, // z = 7
    ]);
    const uvs = Array.from(boxUvs(positions, null, 9));
    expect(uvs.slice(0, 6)).toEqual([3, -1, 3, -4, 5, -1]);
    expect(uvs.slice(6, 12)).toEqual([1, 2, 3, 2, 1, 6]);
    expect(uvs.slice(12, 18)).toEqual([1, -1, 3, -1, 1, -4]);
  });

  it("follows an index", () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(Array.from(boxUvs(positions, [0, 2, 1], 3))).toEqual([0, 0, 1, 0, 0, 1]);
  });
});

describe("groupTriangles", () => {
  it("sorts triangles by layer, keeping their order within one", () => {
    // Four triangles: layers 2, 0, 2, −1 (by their first vertex).
    const layers = [2, 2, 2, 0, 0, 0, 2, 2, 2, OWN_TEXTURE_LAYER, OWN_TEXTURE_LAYER, OWN_TEXTURE_LAYER];
    const index = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const { index: sorted, groups } = groupTriangles(index, layers, 12, 4);
    expect(Array.from(sorted)).toEqual([9, 10, 11, 3, 4, 5, 0, 1, 2, 6, 7, 8]);
    expect(groups).toEqual([
      { layer: OWN_TEXTURE_LAYER, start: 0, count: 3 },
      { layer: 0, start: 3, count: 3 },
      { layer: 2, start: 6, count: 6 },
    ]);
  });

  it("draws a layer past the last one as plain colour, and skips hidden triangles", () => {
    const layers = [5, 5, 5, 1, 1, 1];
    // Only the second triangle is in the index.
    const { index, groups } = groupTriangles([3, 4, 5], layers, 6, 2);
    expect(Array.from(index)).toEqual([3, 4, 5]);
    expect(groups).toEqual([{ layer: 1, start: 0, count: 3 }]);
    expect(groupTriangles([0, 1, 2], layers, 6, 2).groups).toEqual([{ layer: 0, start: 0, count: 3 }]);
  });
});

describe("tintColours", () => {
  const grey = [0.5, 0.5, 0.5] as const;

  it("keeps a plain vertex's colour and shows the model's own image as it is", () => {
    const colours = [0.2, 0.4, 0.6, 1, 0.3, 0.3, 0.3, 1];
    expect(Array.from(tintColours(colours, [0, OWN_TEXTURE_LAYER], 2, [], 0.6))).toEqual([
      expect.closeTo(0.2), expect.closeTo(0.4), expect.closeTo(0.6), 1, 1, 1,
    ]);
    // Not decoded yet: its colour.
    expect(Array.from(tintColours(colours, [0, OWN_TEXTURE_LAYER], 2, [], 0.6, false)).slice(3)).toEqual([
      expect.closeTo(0.3), expect.closeTo(0.3), expect.closeTo(0.3),
    ]);
  });

  it("brings a texture's brightness to the element's colour", () => {
    // An element twice as light as the texture's mean, the same hue.
    const tint = tintColours([1, 1, 1, 1], [1], 1, [grey], 0.6);
    expect(Array.from(tint)).toEqual([2, 2, 2]);
    // The same colour: the photograph as it is.
    expect(Array.from(tintColours([0.5, 0.5, 0.5, 1], [1], 1, [grey], 0.6))).toEqual([1, 1, 1]);
  });

  it("pulls the hue part of the way to the element's colour", () => {
    const [r, g, b] = tintColours([0.6, 0.4, 0.4, 1], [1], 1, [grey], 0.6);
    expect(r).toBeGreaterThan(g);
    expect(g).toBeCloseTo(b);
    // Fully pulled, red over green would be 1.5; with none, 1.
    expect(r / g).toBeGreaterThan(1.2);
    expect(r / g).toBeLessThan(1.5);
  });
});

describe("reliefPixels", () => {
  it("turns a flat texel into a flat normal, with the roughness in green", () => {
    const { normal, roughness } = reliefPixels([128, 128, 200, 255]);
    expect(normal[0]).toBe(128);
    expect(normal[1]).toBe(127);
    expect(normal[2]).toBeGreaterThan(250);
    expect(Array.from(roughness)).toEqual([255, 200, 0, 255]);
  });

  it("turns the image's up over, for coordinates whose v runs down", () => {
    const { normal } = reliefPixels([128, 255, 0, 255]);
    expect(normal[1]).toBe(0);
  });
});
