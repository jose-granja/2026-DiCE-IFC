/**
 * Realistic materials and the model's own textures, in a form the tracer can
 * read. The viewer draws library textures with a shader patch (a triplanar
 * projection out of one texture array, tinted per element: `renderer.ts`,
 * `applyIfcLiteMaterialFinish`) that MuTracer cannot run, so Render's proxy of
 * a textured batch is built from plain parts instead:
 *
 * - texture coordinates projected as the viewer's shader projects them, per
 *   triangle along its face's main axis, in metres (`boxUvs`);
 * - the triangles sorted into one geometry group per texture (`groupTriangles`),
 *   each drawn with an ordinary material carrying that texture;
 * - a colour per vertex that the tracer multiplies the texture by, worked out
 *   so texture × colour is what the shader draws (`tintColours`).
 *
 * Pure: no canvas, no renderer. `session.ts` puts them together.
 */

/** `aSurfaceLayer` for the model's own texture (as in `renderer.ts`). */
export const OWN_TEXTURE_LAYER = -1;

/**
 * Texture coordinates in metres, as the viewer's shader projects a library
 * texture: along the axis the face looks down most squarely, with the image's
 * right and top running along X: +Z, +Y; Y: +X, −Z; Z: +X, +Y (image rows run
 * top-down, so v grows downwards on walls). The shader blends the three
 * projections near 45°; a triangle here takes the nearest one, which is the
 * same on the faces of a building.
 *
 * Per triangle, from its corners, so a vertex shared by faces looking along
 * different axes takes the last one's (IFC batches give each triangle its own
 * three vertices, so this does not happen in practice).
 */
export function boxUvs(
  positions: ArrayLike<number>,
  index: ArrayLike<number> | null,
  vertexCount: number,
): Float32Array {
  const uvs = new Float32Array(vertexCount * 2);
  const triangles = index ? index.length : vertexCount;
  for (let t = 0; t + 2 < triangles; t += 3) {
    const a = index ? index[t] : t;
    const b = index ? index[t + 1] : t + 1;
    const c = index ? index[t + 2] : t + 2;
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const e1x = positions[b * 3] - ax, e1y = positions[b * 3 + 1] - ay, e1z = positions[b * 3 + 2] - az;
    const e2x = positions[c * 3] - ax, e2y = positions[c * 3 + 1] - ay, e2z = positions[c * 3 + 2] - az;
    const nx = Math.abs(e1y * e2z - e1z * e2y);
    const ny = Math.abs(e1z * e2x - e1x * e2z);
    const nz = Math.abs(e1x * e2y - e1y * e2x);
    const axis = nx >= ny && nx >= nz ? 0 : ny >= nz ? 1 : 2;
    for (const v of [a, b, c]) {
      const x = positions[v * 3], y = positions[v * 3 + 1], z = positions[v * 3 + 2];
      if (axis === 0) {
        uvs[v * 2] = z;
        uvs[v * 2 + 1] = -y;
      } else if (axis === 1) {
        uvs[v * 2] = x;
        uvs[v * 2 + 1] = z;
      } else {
        uvs[v * 2] = x;
        uvs[v * 2 + 1] = -y;
      }
    }
  }
  return uvs;
}

export type TriangleGroup = {
  /** The layer every triangle in it draws: `OWN_TEXTURE_LAYER`, 0 (none) or a library layer + 1. */
  layer: number;
  /** First index of the group, and how many, as `BufferGeometry.addGroup` takes them. */
  start: number;
  count: number;
};

/**
 * The batch's triangles sorted by the layer they draw (an element's vertices
 * share one), so each texture is one group. Order within a group is kept.
 * Layers outside `OWN_TEXTURE_LAYER`…`maxLayer` draw as plain colour.
 */
export function groupTriangles(
  index: ArrayLike<number> | null,
  layers: ArrayLike<number>,
  vertexCount: number,
  maxLayer: number,
): { index: Uint32Array; groups: TriangleGroup[] } {
  const length = index ? index.length - (index.length % 3) : vertexCount - (vertexCount % 3);
  const at = (i: number) => (index ? index[i] : i);
  const slot = (vertex: number) => {
    const layer = Math.round(layers[vertex] ?? 0);
    return layer >= OWN_TEXTURE_LAYER && layer <= maxLayer ? layer - OWN_TEXTURE_LAYER : -OWN_TEXTURE_LAYER;
  };
  const slots = maxLayer - OWN_TEXTURE_LAYER + 1;
  const counts = new Uint32Array(slots);
  for (let t = 0; t < length; t += 3) counts[slot(at(t))] += 3;
  const starts = new Uint32Array(slots);
  for (let s = 1; s < slots; s += 1) starts[s] = starts[s - 1] + counts[s - 1];
  const sorted = new Uint32Array(length);
  const next = starts.slice();
  for (let t = 0; t < length; t += 3) {
    const s = slot(at(t));
    sorted[next[s]] = at(t);
    sorted[next[s] + 1] = at(t + 1);
    sorted[next[s] + 2] = at(t + 2);
    next[s] += 3;
  }
  const groups: TriangleGroup[] = [];
  for (let s = 0; s < slots; s += 1) {
    if (counts[s] > 0) groups.push({ layer: s + OWN_TEXTURE_LAYER, start: starts[s], count: counts[s] });
  }
  return { index: sorted, groups };
}

const LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * The colour each vertex gives the tracer, which multiplies a texture by it.
 *
 * - A library texture: what the viewer's shader multiplies the photograph by —
 *   its brightness brought to the element's colour in full, its hue `pull` of
 *   the way (`SURFACE_COLOUR_PULL`). From the element's colour as stored, not
 *   after the raster's whitish darkening: Render traces plain elements in the
 *   stored colour, and a textured wall must come out as light as a plain one
 *   beside it.
 * - The model's own texture: white, so the image shows as it is (the viewer
 *   draws it in place of the colour, not tinted by it).
 * - Anything else: its colour.
 *
 * `colours` is the batch's RGBA (linear, as drawn); `means` each library
 * layer's mean colour, linear RGB. Without `ownImage` (not decoded yet) the
 * own texture's vertices keep their colour.
 */
export function tintColours(
  colours: ArrayLike<number>,
  layers: ArrayLike<number>,
  vertexCount: number,
  means: ReadonlyArray<readonly [number, number, number]>,
  pull: number,
  ownImage = true,
): Float32Array {
  const out = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v += 1) {
    const r = colours[v * 4], g = colours[v * 4 + 1], b = colours[v * 4 + 2];
    const layer = Math.round(layers[v] ?? 0);
    if (layer === OWN_TEXTURE_LAYER && ownImage) {
      out[v * 3] = out[v * 3 + 1] = out[v * 3 + 2] = 1;
      continue;
    }
    const mean = layer > 0 ? means[layer - 1] : undefined;
    if (!mean) {
      out[v * 3] = r;
      out[v * 3 + 1] = g;
      out[v * 3 + 2] = b;
      continue;
    }
    const want = [Math.max(r, 0), Math.max(g, 0), Math.max(b, 0)];
    const m = mean.map((c) => Math.max(c, 0.02));
    const lumaWant = want[0] * LUMA[0] + want[1] * LUMA[1] + want[2] * LUMA[2];
    const lumaMean = m[0] * LUMA[0] + m[1] * LUMA[1] + m[2] * LUMA[2];
    const bright = Math.min(6, Math.max(0.2, lumaWant / lumaMean));
    for (let c = 0; c < 3; c += 1) {
      const hue = Math.min(4, Math.max(0.25, want[c] / (m[c] * bright)));
      out[v * 3 + c] = bright * (1 + (hue - 1) * pull);
    }
  }
  return out;
}

/**
 * A layer's relief (`relief.ts`: RGBA = normal x, y in the OpenGL convention,
 * roughness, occlusion) as the two maps a standard material reads.
 *
 * - Normal: RGB = x, y, z. y is turned over: the image's top is up on the
 *   model, and `boxUvs`' v grows downwards, so the tangent frame's v axis is
 *   the image's down.
 * - Roughness in G (three's channel for it); metalness, in B, is 0.
 */
export function reliefPixels(detail: ArrayLike<number>): { normal: Uint8ClampedArray; roughness: Uint8ClampedArray } {
  const pixels = detail.length - (detail.length % 4);
  const normal = new Uint8ClampedArray(pixels);
  const roughness = new Uint8ClampedArray(pixels);
  for (let i = 0; i < pixels; i += 4) {
    const x = detail[i] / 127.5 - 1;
    const y = detail[i + 1] / 127.5 - 1;
    const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
    normal[i] = detail[i];
    normal[i + 1] = 255 - detail[i + 1];
    normal[i + 2] = Math.round((z * 0.5 + 0.5) * 255);
    normal[i + 3] = 255;
    roughness[i] = 255;
    roughness[i + 1] = detail[i + 2];
    roughness[i + 2] = 0;
    roughness[i + 3] = 255;
  }
  return { normal, roughness };
}
