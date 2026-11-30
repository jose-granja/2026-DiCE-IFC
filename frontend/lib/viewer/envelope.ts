/**
 * The building envelope: which of the model's own triangles can be seen from
 * outside, and what fills in for the ones only a sliver of which can.
 *
 * Computed from geometry alone, never from `IsExternal`, which is too often
 * missing or wrong. The model is drawn from many directions over a sphere with
 * each triangle in a colour that is its number; every number that reaches the
 * picture belongs to a triangle seen from outside. The envelope keeps the IFC's
 * own triangles wherever it can.
 *
 * **Openings.** Seen through a window with no glazing, or an open door, the
 * inside of the building would count as outside. So each view's depth is
 * *closed* (a morphological closing: a min filter, then a max filter, over a
 * square `openingWidth` wide): any hole narrower than that is filled with the
 * depth of the wall around it. A pixel much deeper than the closed depth was
 * seen through such a hole, and does not count. Openings wider than
 * `openingWidth` (a gate, a passage, a courtyard) stay open. The closing only
 * lowers depth, so a convex outline is unchanged, and `DEPTH_TOLERANCE` keeps
 * window reveals and recessed glazing, which sit just behind the wall face.
 *
 * **Partly seen triangles.** A floor slab whose edge sticks out past the façade
 * as a ledge has one or two huge top triangles, and outside sees only the
 * ledge's strip of them. Kept whole, they would lid every storey. So each view
 * also counts each triangle's pixels against its projected area: the largest
 * share seen in any view is its `share`. A triangle under `minShare` is dropped
 * and replaced by a **patch**: it is cut into pieces (longest-edge bisection)
 * which are tested again, among everything else, until each piece is either
 * seen well enough, unseen, or as small as `minEdge`. The pieces kept fill the
 * gap — the ledge's strip, in the slab's plane and with its colour.
 *
 * three r185 no longer maps `gl_FragColor` for GLSL3, so each fragment shader
 * declares its own output. Every pass is drawn with plain shaders that write
 * no logarithmic depth, so the viewer's `logarithmicDepthBuffer` does not reach
 * them: the orthographic depth here is linear.
 */

import * as THREE from "three";

import {
  cuttingSegments,
  fanTriangles,
  planeFrame,
  straightenPatch,
  to2D,
  type PlaneFrame,
  type Polygon,
} from "./envelope-edges";

/** How far behind the closed surface a pixel may be and still count as outside, in metres. */
export const DEPTH_TOLERANCE = 0.5;
/** Views spread over the whole sphere: from below too, for the underside of slabs. */
export const DEFAULT_VIEWS = 96;
/** Widest filter the GPU pass runs, in pixels each side. */
export const MAX_CLOSING_RADIUS = 256;
/** Fewer pixels than this cannot say what share of a triangle was seen. */
export const MIN_MEASURABLE_PIXELS = 16;
/** Below this share of its area seen from outside, a triangle is replaced by a patch. */
export const DEFAULT_MIN_SHARE = 0.25;
/** Patch pieces are first cut to this length, in metres, before any is tested. */
export const PATCH_START_EDGE = 2;
/** And never cut finer than this. */
export const PATCH_MIN_EDGE = 0.25;

/** The triangles to test: one geometry each, drawn where `matrixWorld` puts it. */
export type EnvelopeSource = {
  /** Three vertices per triangle, not indexed: `gl_VertexID / 3` is the triangle. */
  positions: Float32Array;
  matrixWorld: THREE.Matrix4;
};

/** Where every view looks from: the same for each pass, so pixels mean the same area. */
export type EnvelopeFrame = { center: THREE.Vector3; radius: number; resolution: number };

export type VisibilityOptions = {
  /** Openings narrower than this, in metres, are treated as closed. 0 keeps every opening. */
  openingWidth: number;
  views?: number;
  /** Defaults to one around every source (`envelopeFrame`). */
  frame?: EnvelopeFrame;
  depthTolerance?: number;
  /** 0–1 through this pass. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
};

export type EnvelopeOptions = Omit<VisibilityOptions, "frame"> & {
  /** Share of its area a triangle must show in some view to be kept whole; 0 keeps any triangle seen. */
  minShare: number;
  startEdge?: number;
  minEdge?: number;
  resolution?: number;
  /**
   * Run a patch's edges along the lines where other faces meet its plane (a
   * wall on a slab), instead of the piece grid's steps (`envelope-edges.ts`).
   * On unless turned off.
   */
  straightEdges?: boolean;
  /**
   * Merge coplanar neighbours of one element and colour into fewer triangles,
   * the surface unchanged (`envelope-simplify.ts`). Done by the renderer, which
   * knows the elements. On unless turned off.
   */
  simplify?: boolean;
};

/** Per triangle of one source. */
export type TriangleVisibility = {
  /** 1 when any pixel of the triangle was seen from outside. */
  seen: Uint8Array;
  /** The largest share of its area seen in any one view, 0–1. */
  share: Float32Array;
};

/** A dropped triangle's visible part: world positions, three vertices per piece. */
export type EnvelopePatch = { source: number; triangle: number; positions: Float32Array };

export type EnvelopeOutcome = {
  /** Per source, 1 per triangle kept whole. */
  keep: Uint8Array[];
  patches: EnvelopePatch[];
};

/** `n` unit directions spread evenly over the sphere (a Fibonacci lattice). */
export function fibonacciDirections(n: number): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - y * y);
    out.push(new THREE.Vector3(Math.cos(golden * i) * r, y, Math.sin(golden * i) * r));
  }
  return out;
}

/**
 * Pixels each side of the closing's square, so a hole `openingWidth` wide, or
 * narrower, is filled: a square `2r + 1` pixels across fills anything narrower.
 */
export function closingRadius(openingWidth: number, pixelsPerMetre: number): number {
  if (openingWidth <= 0) return 0;
  return Math.min(MAX_CLOSING_RADIUS, Math.max(1, Math.ceil((openingWidth * pixelsPerMetre) / 2)));
}

/** About 8 pixels a metre on a 120 m building, more on a small one, within what a GPU reads back quickly. */
export function defaultResolution(radius: number): number {
  return radius > 60 ? 2048 : 1024;
}

const FULLSCREEN_VERTEX = /* glsl */ `
  void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

/** Triangle number + 1 in RGBA8, little end first; 0 is the background. */
const ID_VERTEX = /* glsl */ `
  uniform uint uBase;
  flat out uint vId;
  void main() {
    vId = uBase + uint(gl_VertexID / 3) + 1u;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
const ID_FRAGMENT = /* glsl */ `
  layout(location = 0) out highp vec4 outColor;
  flat in uint vId;
  void main() {
    outColor = vec4(
      float(vId & 255u), float((vId >> 8) & 255u),
      float((vId >> 16) & 255u), float((vId >> 24) & 255u)) / 255.0;
  }
`;

/** One direction of a separable min or max filter. */
const FILTER_FRAGMENT = /* glsl */ `
  layout(location = 0) out highp vec4 outColor;
  uniform sampler2D uSource;
  uniform int uRadius;
  uniform ivec2 uStep;
  uniform bool uMax;
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    ivec2 last = textureSize(uSource, 0) - 1;
    float v = texelFetch(uSource, p, 0).r;
    for (int i = 1; i <= uRadius; i++) {
      float a = texelFetch(uSource, clamp(p + uStep * i, ivec2(0), last), 0).r;
      float b = texelFetch(uSource, clamp(p - uStep * i, ivec2(0), last), 0).r;
      v = uMax ? max(v, max(a, b)) : min(v, min(a, b));
    }
    outColor = vec4(v, 0.0, 0.0, 1.0);
  }
`;

/** The id where the pixel is on the closed surface, else the background. */
const MASK_FRAGMENT = /* glsl */ `
  layout(location = 0) out highp vec4 outColor;
  uniform sampler2D uIds;
  uniform sampler2D uDepth;
  uniform sampler2D uClosed;
  uniform float uTolerance;
  void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    float depth = texelFetch(uDepth, p, 0).r;
    float closed = texelFetch(uClosed, p, 0).r;
    outColor = depth - closed > uTolerance ? vec4(0.0) : texelFetch(uIds, p, 0);
  }
`;

function nearestTarget(size: number, options: THREE.RenderTargetOptions = {}) {
  return new THREE.WebGLRenderTarget(size, size, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
    ...options,
  });
}

/**
 * Give the page a turn between views. A task, not an animation frame: a hidden
 * tab gets no frames at all, and the envelope would stall until it is shown.
 */
const yieldToPage = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A frame around every source: the bounding sphere, a little larger. */
export function envelopeFrame(sources: EnvelopeSource[], resolution?: number): EnvelopeFrame {
  const bounds = new THREE.Box3();
  const local = new THREE.Box3();
  for (const source of sources) {
    if (source.positions.length === 0) continue;
    local.setFromArray(source.positions).applyMatrix4(source.matrixWorld);
    bounds.union(local);
  }
  const sphere = bounds.isEmpty() ? new THREE.Sphere() : bounds.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 1e-3) * 1.02;
  return { center: sphere.center, radius, resolution: resolution ?? defaultResolution(radius) };
}

/** World area and unit normal of every triangle, all sources end to end. */
function triangleGeometry(sources: EnvelopeSource[], total: number) {
  const area = new Float32Array(total);
  const normal = new Float32Array(total * 3);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  let t = 0;
  for (const source of sources) {
    const p = source.positions;
    const m = source.matrixWorld;
    for (let i = 0; i < p.length; i += 9, t++) {
      a.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m);
      b.set(p[i + 3], p[i + 4], p[i + 5]).applyMatrix4(m);
      c.set(p[i + 6], p[i + 7], p[i + 8]).applyMatrix4(m);
      b.sub(a);
      c.sub(a);
      b.cross(c);
      const twice = b.length();
      area[t] = twice / 2;
      if (twice > 0) b.divideScalar(twice);
      normal[t * 3] = b.x;
      normal[t * 3 + 1] = b.y;
      normal[t * 3 + 2] = b.z;
    }
  }
  return { area, normal };
}

/**
 * For each source and triangle: whether it was seen from outside, and the
 * largest share of its area seen in one view.
 *
 * Draws on the viewer's own `WebGLRenderer`, yielding after every view so the
 * page stays responsive, and puts its render target and clear colour back
 * after every view: the viewer keeps drawing its own frames in between.
 */
export async function visibleTriangles(
  renderer: THREE.WebGLRenderer,
  sources: EnvelopeSource[],
  options: VisibilityOptions,
): Promise<TriangleVisibility[]> {
  const result = sources.map((s) => ({
    seen: new Uint8Array(s.positions.length / 9),
    share: new Float32Array(s.positions.length / 9),
  }));
  const total = result.reduce((n, r) => n + r.seen.length, 0);
  if (total === 0) return result;
  if (total >= 0xffffffff) throw new Error("Too many triangles to number in 32 bits");

  const disposables: Array<{ dispose(): void }> = [];
  const scene = new THREE.Scene();
  let base = 0;
  // Triangle number → source, by the first triangle of each.
  const firsts: number[] = [];
  for (const source of sources) {
    firsts.push(base);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(source.positions, 3));
    const material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: ID_VERTEX,
      fragmentShader: ID_FRAGMENT,
      uniforms: { uBase: { value: base } },
      // IFC winding is unreliable (see `renderer.ts#material`).
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(source.matrixWorld);
    mesh.frustumCulled = false;
    scene.add(mesh);
    disposables.push(geometry, material);
    base += source.positions.length / 9;
  }
  scene.updateMatrixWorld(true);

  const frame = options.frame ?? envelopeFrame(sources);
  const { center, radius, resolution } = frame;
  const pixelsPerMetre = resolution / (2 * radius);
  const pixelsPerSquareMetre = pixelsPerMetre * pixelsPerMetre;
  const closing = closingRadius(options.openingWidth, pixelsPerMetre);
  const views = fibonacciDirections(options.views ?? DEFAULT_VIEWS);
  const { area, normal } = triangleGeometry(sources, total);

  const camera = new THREE.OrthographicCamera(-radius, radius, radius, -radius, radius, 3 * radius);
  const depthRange = camera.far - camera.near;

  const idTarget = nearestTarget(resolution, {
    depthBuffer: true,
    depthTexture: new THREE.DepthTexture(resolution, resolution, THREE.FloatType),
  });
  const floatOptions = { type: THREE.FloatType, format: THREE.RedFormat, depthBuffer: false };
  const ping = nearestTarget(resolution, floatOptions);
  const pong = nearestTarget(resolution, floatOptions);
  const maskTarget = nearestTarget(resolution, { depthBuffer: false });
  disposables.push(idTarget, idTarget.depthTexture!, ping, pong, maskTarget);

  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeometry = new THREE.PlaneGeometry(2, 2);
  const filter = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: FULLSCREEN_VERTEX,
    fragmentShader: FILTER_FRAGMENT,
    uniforms: {
      uSource: { value: null },
      uRadius: { value: closing },
      uStep: { value: new THREE.Vector2(1, 0) },
      uMax: { value: false },
    },
    depthTest: false,
    depthWrite: false,
  });
  const mask = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: FULLSCREEN_VERTEX,
    fragmentShader: MASK_FRAGMENT,
    uniforms: {
      uIds: { value: idTarget.texture },
      uDepth: { value: idTarget.depthTexture },
      uClosed: { value: null },
      uTolerance: { value: (options.depthTolerance ?? DEPTH_TOLERANCE) / depthRange },
    },
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.Mesh(quadGeometry, filter);
  quad.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(quad);
  disposables.push(quadGeometry, filter, mask);

  const pass = (material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget) => {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quadScene, quadCamera);
  };
  const filterPass = (source: THREE.Texture, target: THREE.WebGLRenderTarget, step: [number, number], max: boolean) => {
    filter.uniforms.uSource.value = source;
    (filter.uniforms.uStep.value as THREE.Vector2).set(step[0], step[1]);
    filter.uniforms.uMax.value = max;
    pass(filter, target);
  };

  const pixels = new Uint8Array(resolution * resolution * 4);
  // Pixels per triangle in this view, and which triangles have any.
  const counts = new Uint32Array(total);
  const touched = new Uint32Array(total);
  const seen = new Uint8Array(total);
  const share = new Float32Array(total);
  const tally = (direction: THREE.Vector3) => {
    let n = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const id = (pixels[i] | (pixels[i + 1] << 8) | (pixels[i + 2] << 16) | (pixels[i + 3] << 24)) >>> 0;
      if (id === 0) continue;
      const t = id - 1;
      if (counts[t]++ === 0) touched[n++] = t;
    }
    for (let k = 0; k < n; k++) {
      const t = touched[k];
      seen[t] = 1;
      const whole = area[t] * pixelsPerSquareMetre;
      const facing = Math.abs(
        normal[t * 3] * direction.x + normal[t * 3 + 1] * direction.y + normal[t * 3 + 2] * direction.z,
      );
      const expected = whole * facing;
      if (whole < MIN_MEASURABLE_PIXELS) {
        // Too small to measure from any side: seen at all is seen whole.
        share[t] = 1;
      } else if (expected >= MIN_MEASURABLE_PIXELS) {
        // Edge-on views say nothing: a slab top seen from the horizon fills a few pixels either way.
        share[t] = Math.max(share[t], Math.min(1, counts[t] / expected));
      }
      counts[t] = 0;
    }
  };

  const previousTarget = renderer.getRenderTarget();
  const previousClear = renderer.getClearColor(new THREE.Color());
  const previousAlpha = renderer.getClearAlpha();
  const previousAutoClear = renderer.autoClear;
  const restore = () => {
    renderer.setRenderTarget(previousTarget);
    renderer.setClearColor(previousClear, previousAlpha);
    renderer.autoClear = previousAutoClear;
  };

  try {
    for (let v = 0; v < views.length; v++) {
      if (options.signal?.aborted) throw new DOMException("Envelope cancelled", "AbortError");
      const direction = views[v];
      camera.position.copy(center).addScaledVector(direction, 2 * radius);
      // Looking straight up or down, Y cannot be "up".
      if (Math.abs(direction.y) > 0.99) camera.up.set(0, 0, 1);
      else camera.up.set(0, 1, 0);
      camera.lookAt(center);
      camera.updateMatrixWorld();

      renderer.autoClear = true;
      renderer.setClearColor(0x000000, 0);
      renderer.setRenderTarget(idTarget);
      renderer.render(scene, camera);

      let read: THREE.WebGLRenderTarget = idTarget;
      if (closing > 0) {
        // Closing = min (spread the near surface over holes), then max (pull the outline back).
        filterPass(idTarget.depthTexture!, ping, [1, 0], false);
        filterPass(ping.texture, pong, [0, 1], false);
        filterPass(pong.texture, ping, [1, 0], true);
        filterPass(ping.texture, pong, [0, 1], true);
        mask.uniforms.uClosed.value = pong.texture;
        pass(mask, maskTarget);
        read = maskTarget;
      }
      restore();

      await renderer.readRenderTargetPixelsAsync(read, 0, 0, resolution, resolution, pixels);
      tally(direction);
      options.onProgress?.((v + 1) / views.length);
      await yieldToPage();
    }
  } finally {
    restore();
    for (const d of disposables) d.dispose();
  }

  result.forEach((r, s) => {
    const first = firsts[s];
    r.seen.set(seen.subarray(first, first + r.seen.length));
    r.share.set(share.subarray(first, first + r.share.length));
  });
  return result;
}

/** Squared length of a triangle's longest edge; `p` holds it at `i`. */
function longestEdgeSquared(p: ArrayLike<number>, i: number): number {
  const d = (u: number, v: number) => {
    const x = p[i + u] - p[i + v], y = p[i + u + 1] - p[i + v + 1], z = p[i + u + 2] - p[i + v + 2];
    return x * x + y * y + z * z;
  };
  return Math.max(d(0, 3), d(3, 6), d(6, 0));
}

/**
 * Cut a triangle at the middle of its longest edge, again and again, until no
 * piece has an edge longer than `maxEdge`; push the pieces' corners onto `out`.
 * Bisection keeps a long thin sliver thin, rather than cutting it into ever
 * thinner splinters as a split into four would.
 */
export function bisectTriangle(p: ArrayLike<number>, i: number, maxEdge: number, out: number[]): void {
  const stack: number[][] = [Array.from({ length: 9 }, (_, k) => p[i + k])];
  const limit = maxEdge * maxEdge;
  while (stack.length > 0) {
    const t = stack.pop()!;
    if (longestEdgeSquared(t, 0) <= limit) {
      out.push(...t);
      continue;
    }
    const lengths = [0, 3, 6].map((u) => {
      const v = (u + 3) % 9;
      return (t[u] - t[v]) ** 2 + (t[u + 1] - t[v + 1]) ** 2 + (t[u + 2] - t[v + 2]) ** 2;
    });
    // Corners a, b on the longest edge, c opposite.
    const e = lengths.indexOf(Math.max(...lengths)) * 3;
    const a = t.slice(e, e + 3);
    const b = t.slice((e + 3) % 9, ((e + 3) % 9) + 3);
    const c = t.slice((e + 6) % 9, ((e + 6) % 9) + 3);
    const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    stack.push([...a, ...m, ...c], [...m, ...b, ...c]);
  }
}

/**
 * The envelope: which triangles to keep whole, and the patches for those only
 * a little of which is seen (see the file's comment).
 */
export async function computeEnvelopeTriangles(
  renderer: THREE.WebGLRenderer,
  sources: EnvelopeSource[],
  options: EnvelopeOptions,
): Promise<EnvelopeOutcome> {
  const minShare = options.minShare;
  const startEdge = options.startEdge ?? PATCH_START_EDGE;
  const minEdge = Math.min(options.minEdge ?? PATCH_MIN_EDGE, startEdge);
  const frame = envelopeFrame(sources, options.resolution);
  // One pass to find them, then one per halving from startEdge down to minEdge.
  const levels = minShare > 0 ? Math.ceil(Math.log2(startEdge / minEdge)) + 1 : 0;
  const passes = 1 + levels;
  const progress = (pass: number) => (fraction: number) => options.onProgress?.((pass + fraction) / passes);
  const visibility = (passSources: EnvelopeSource[], pass: number) =>
    visibleTriangles(renderer, passSources, { ...options, frame, onProgress: progress(pass) });

  const first = await visibility(sources, 0);
  const keep = first.map(({ seen, share }) =>
    seen.map((s, t) => (s === 1 && (minShare <= 0 || share[t] >= minShare) ? 1 : 0)),
  );

  // Every triangle in world space, all sources end to end: where they meet a
  // dropped triangle's plane is where its patch's edges go.
  const corner = new THREE.Vector3();
  const totalTriangles = sources.reduce((n, source) => n + source.positions.length / 9, 0);
  const world = new Float64Array(totalTriangles * 9);
  const firstOf: number[] = [];
  {
    let w = 0;
    for (const source of sources) {
      firstOf.push(w / 9);
      const p = source.positions;
      for (let i = 0; i < p.length; i += 3, w += 3) {
        corner.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(source.matrixWorld);
        world[w] = corner.x;
        world[w + 1] = corner.y;
        world[w + 2] = corner.z;
      }
    }
  }

  // The dropped triangles seen at all, and whose they were.
  const owners: Array<{ source: number; triangle: number; global: number }> = [];
  const pieces: number[] = [];
  const pieceOwner: number[] = [];
  const occluders: EnvelopeSource[] = sources.map((source, s) => {
    const { seen } = first[s];
    const kept: number[] = [];
    const p = source.positions;
    for (let t = 0; t < seen.length; t++) {
      const i = t * 9;
      if (seen[t] === 0 || keep[s][t] === 1) {
        for (let k = 0; k < 9; k++) kept.push(p[i + k]);
        continue;
      }
      const global = firstOf[s] + t;
      const before = pieces.length;
      bisectTriangle(world, global * 9, startEdge, pieces);
      for (let n = before; n < pieces.length; n += 9) pieceOwner.push(owners.length);
      owners.push({ source: s, triangle: t, global });
    }
    // Without the dropped triangle, so its pieces do not fight it for the same pixels.
    return { positions: new Float32Array(kept), matrixWorld: source.matrixWorld };
  });

  const accepted = owners.map(() => [] as number[]);
  let current = { positions: new Float32Array(pieces), owner: Uint32Array.from(pieceOwner) };
  let edge = startEdge;
  const identity = new THREE.Matrix4();
  for (let level = 0; level < levels && current.owner.length > 0; level++) {
    const [tested] = (await visibility([{ positions: current.positions, matrixWorld: identity }, ...occluders], level + 1));
    const final = edge <= minEdge * 1.0001 || level === levels - 1;
    const next: number[] = [];
    const nextOwner: number[] = [];
    for (let t = 0; t < current.owner.length; t++) {
      if (tested.seen[t] === 0) continue;
      const i = t * 9;
      if (final || tested.share[t] >= minShare) {
        for (let k = 0; k < 9; k++) accepted[current.owner[t]].push(current.positions[i + k]);
        continue;
      }
      const before = next.length;
      bisectTriangle(current.positions, i, edge / 2, next);
      for (let n = before; n < next.length; n += 9) nextOwner.push(current.owner[t]);
    }
    current = { positions: new Float32Array(next), owner: Uint32Array.from(nextOwner) };
    edge /= 2;
  }

  if (options.straightEdges !== false) straightenPatches(world, owners, accepted, minEdge);
  options.onProgress?.(1);

  const patches: EnvelopePatch[] = [];
  accepted.forEach((positions, o) => {
    if (positions.length > 0) {
      patches.push({ source: owners[o].source, triangle: owners[o].triangle, positions: new Float32Array(positions) });
    }
  });
  return { keep, patches };
}

/**
 * Replace each patch's pieces with regions bounded by where other faces meet
 * its triangle's plane, where the pieces cover them (`envelope-edges.ts`).
 * `accepted[o]` is rewritten in place.
 */
function straightenPatches(
  world: Float64Array,
  owners: Array<{ global: number }>,
  accepted: number[][],
  minEdge: number,
): void {
  const withPieces: Array<{ owner: number; index: number; frame: PlaneFrame }> = [];
  owners.forEach(({ global }, owner) => {
    if (accepted[owner].length === 0) return;
    const frame = planeFrame(world, global * 9);
    if (frame) withPieces.push({ owner, index: global, frame });
  });
  if (withPieces.length === 0) return;
  const segments = cuttingSegments(world, withPieces);

  withPieces.forEach(({ owner, index, frame }, k) => {
    const flat = (p: ArrayLike<number>, i: number): Polygon => [
      ...to2D(frame, p[i], p[i + 1], p[i + 2]),
      ...to2D(frame, p[i + 3], p[i + 4], p[i + 5]),
      ...to2D(frame, p[i + 6], p[i + 7], p[i + 8]),
    ];
    const triangle = flat(world, index * 9);
    const positions = accepted[owner];
    const pieces: Polygon[] = [];
    for (let i = 0; i < positions.length; i += 9) pieces.push(flat(positions, i));
    // A line further than a piece from everything seen cannot be the edge of what was seen.
    const polygons = straightenPatch(triangle, segments[k], pieces, { margin: minEdge });
    const out: number[] = [];
    for (const polygon of polygons) fanTriangles(polygon, frame, out);
    accepted[owner] = out;
  });
}
