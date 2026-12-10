/**
 * The light Render traces under, from the viewer's light conditions.
 *
 * The raster view lights by a hemisphere light: one colour from above, another
 * from below. The path tracer wants that as an environment map, so this is the
 * same thing written as an equirectangular image — sky above the horizon,
 * ground below, blended over a narrow band either side so the horizon does not
 * read as a seam in reflections. Pure, so it is tested without a GPU.
 */

export type Rgb = [number, number, number];

/** Degrees either side of the horizon over which sky and ground blend. */
const HORIZON_BLEND = 8;

/**
 * Linear RGBA floats, `width × height`, row 0 at the bottom (the nadir), as
 * three.js lays out a `DataTexture` with `flipY = false` — which is the
 * orientation MuTracer's three.js adapter reads.
 */
export function skyPixels(sky: Rgb, ground: Rgb, width = 64, height = 32): Float32Array {
  const pixels = new Float32Array(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    // Elevation of the row's centre, −90° at the bottom to +90° at the top.
    const elevation = ((row + 0.5) / height) * 180 - 90;
    const t = Math.min(1, Math.max(0, (elevation + HORIZON_BLEND) / (2 * HORIZON_BLEND)));
    // Brighter towards the zenith, as a real sky is, but never past its colour.
    const lift = elevation > 0 ? 0.85 + 0.15 * Math.sin((elevation * Math.PI) / 180) : 1;
    const colour = [0, 1, 2].map((c) => (ground[c] + (sky[c] * lift - ground[c]) * t));
    for (let column = 0; column < width; column += 1) {
      const at = (row * width + column) * 4;
      pixels[at] = colour[0];
      pixels[at + 1] = colour[1];
      pixels[at + 2] = colour[2];
      pixels[at + 3] = 1;
    }
  }
  return pixels;
}

/**
 * How opaque a see-through batch is: the mean of its colours' alpha. The
 * tracer reads vertex colours as RGB only, so a glass batch's alpha becomes
 * one opacity for its material. RGBA, four values a vertex.
 */
export function meanAlpha(colours: ArrayLike<number>): number {
  let sum = 0;
  let count = 0;
  for (let i = 3; i < colours.length; i += 4) {
    sum += colours[i];
    count += 1;
  }
  return count === 0 ? 1 : Math.min(1, Math.max(0, sum / count));
}
