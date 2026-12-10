"use client";

/**
 * Render: the scene path-traced by MuTracer, over the raster view.
 *
 * MuTracer (`@meimu/mutracer`, MIT) is the path tracer ifclite.com's Render
 * mode is built on. It renders on WebGPU and falls back to WebGL 2, so it
 * keeps ADR 001's rule that nothing may require WebGPU. Loaded on demand —
 * `PathTraceView` imports this module only when Render is switched on.
 *
 * ## What is traced
 *
 * A scene of its own, not the viewer's: one proxy mesh per model batch,
 * sharing the batch's `BufferGeometry` (nothing copied), with a plain
 * standard material in place of the viewer's patched one (edge lines are
 * shader code the tracer cannot run). MuTracer's three.js adapter
 * (`THREESync`) converts it and follows edits: a rebuilt index (hiding,
 * isolating) and the colour attribute (lens, selection) are picked up from the
 * shared geometry. A sync runs first on every tick and keeps the proxies'
 * membership, visibility and placement in step with the viewer, and the sun,
 * sky and backdrop with the display and Render settings.
 *
 * A batch that draws a texture — realistic materials, or the model's own —
 * gets a geometry of its own instead, sharing the positions and normals but
 * with texture coordinates, a colour per vertex and its triangles grouped by
 * texture, each group an ordinary textured material (`textured.ts`). It is
 * rebuilt only when what it was made from changes.
 *
 * Nothing crosses the network: the geometry stays on this machine's GPU, and
 * the denoiser's weights are this origin's `/mutracer/oidn/` (copied there by
 * `scripts/copy-cesium-assets.mts`), never the CDN MuTracer falls back to.
 */

import * as THREE from "three";
import { Engine, RenderLoop, Sync } from "@meimu/mutracer";
import { THREESync } from "@meimu/mutracer/three";

import type { PathTraceSources } from "../renderer";
import { sunDirection } from "../lighting";
import { renderGrading, renderLens, renderQuality, type RenderSettings } from "./settings";
import type { RenderHdri } from "./settings-store";
import { meanAlpha, skyPixels } from "./sky";
import { boxUvs, groupTriangles, OWN_TEXTURE_LAYER, reliefPixels, tintColours, type TriangleGroup } from "./textured";
import type { PathTraceBackend, PathTraceStatus } from "./store";

/** Where `copy-cesium-assets.mts` puts OIDN's weights. Explicit, so MuTracer never asks its CDN. */
const OIDN_WEIGHTS = "/mutracer/oidn/";
/** The sun's strength in the raster rig is for three's Lambert; this is its irradiance in the trace. */
const SUN_SCALE = 3.2;
/** And the sky's radiance. */
const SKY_SCALE = 1.4;
/** A manual sun is a clear day's: slightly warm. */
const MANUAL_SUN_COLOUR: [number, number, number] = [1, 0.96, 0.9];
const MANUAL_SUN_STRENGTH = 0.75;
/** How dark the shadow ground's shadows are, 0–1. */
const SHADOW_ALPHA = 0.6;

export type PathTraceReport = {
  status?: PathTraceStatus;
  samples?: number;
  backend?: PathTraceBackend;
  error?: string | null;
  sectioned?: boolean;
  /** The final image's sample budget, from the quality. */
  maxSamples?: number;
};

export type PathTraceOptions = {
  canvas: HTMLCanvasElement;
  /** The viewer's current state, read on every tick. */
  sources: () => PathTraceSources | null;
  /** Render's own settings and the HDRI, read on every tick. */
  settings: () => { settings: RenderSettings; hdri: RenderHdri | null };
  report: (patch: PathTraceReport) => void;
  /** The viewer swapped its camera (perspective ↔ orthographic): start again. */
  restart: () => void;
};

/** Hands a tick to the session: before `THREESync` converts, and again after it (the lens). */
class CallbackSync extends Sync {
  constructor(engine: Engine, private readonly callback: () => void) {
    super(engine);
  }
  update() {
    this.callback();
  }
}

type Batch = PathTraceSources["batches"][number];
type Surfaces = PathTraceSources["surfaces"];

/** A proxy and what it is drawn with. */
type Proxy = {
  mesh: THREE.Mesh;
  /** The batch's colours, untextured. */
  plain: THREE.MeshStandardMaterial;
  /** The same with the model's own image, while the batch has one. */
  own: THREE.MeshStandardMaterial | null;
  /** The textured geometry, while the batch draws a texture; else the batch's own is shared. */
  textured: { geometry: THREE.BufferGeometry; groups: TriangleGroup[]; layerCount: number } | null;
  /** What `textured` was built from, to rebuild only on a change. */
  inputs: unknown[];
};

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function sameArray(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** A canvas holding RGBA rows, top row first: MuTracer's WebGL path reads canvases, not data, for material maps. */
function canvasTexture(
  pixels: ArrayLike<number>,
  size: number,
  colorSpace: THREE.ColorSpace,
  repeat: THREE.Vector2,
): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const image = new ImageData(size, size);
  image.data.set(pixels as ArrayLike<number>);
  canvas.getContext("2d")!.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  // As the viewer's array: the first row at v = 0.
  texture.flipY = false;
  texture.colorSpace = colorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  // `boxUvs` are in metres; a tile covers `scale` of them.
  texture.repeat.set(1 / Math.max(repeat.x, 1e-3), 1 / Math.max(repeat.y, 1e-3));
  texture.needsUpdate = true;
  return texture;
}

/** Whether the object and every ancestor are visible. */
function shown(object: THREE.Object3D): boolean {
  for (let at: THREE.Object3D | null = object; at; at = at.parent) {
    if (!at.visible) return false;
  }
  return true;
}

export class PathTraceSession {
  private engine: Engine;
  private loop: RenderLoop | null = null;
  private threeSync: THREESync | null = null;
  private resize: ResizeObserver;
  private disposed = false;
  private restarting = false;

  private scene = new THREE.Scene();
  private sun = new THREE.DirectionalLight();
  private proxies = new Map<THREE.Mesh, Proxy>();
  /** One material per realistic-material layer, made from `layerSource`. */
  private layerMaterials: THREE.MeshStandardMaterial[] = [];
  private layerSource: THREE.DataArrayTexture | null = null;
  private camera: PathTraceSources["camera"] | null = null;
  private sky: THREE.DataTexture | null = null;
  private skyKey = "";
  private background = new THREE.Color();
  private sectioned: boolean | null = null;
  private gradingKey = "";
  private qualityKey = "";
  /** Invisible ground under the models that shows their shadows. */
  private ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0xffffff, userData: { mutracerShadowCatcher: true } }),
  );
  private bounds = new THREE.Box3();
  private box = new THREE.Box3();

  private constructor(private readonly options: PathTraceOptions) {
    this.engine = new Engine({ canvas: options.canvas });
    this.scene.add(this.sun, this.sun.target, this.ground);
    this.ground.visible = false;
    this.scene.background = this.background;
    this.resize = new ResizeObserver(() => this.fit());
  }

  /** Starts tracing into `canvas`; resolves once the first frame is scheduled. */
  static async start(options: PathTraceOptions): Promise<PathTraceSession> {
    const session = new PathTraceSession(options);
    try {
      await session.begin();
    } catch (error) {
      session.dispose();
      throw error;
    }
    return session;
  }

  private async begin() {
    const { report } = this.options;
    this.engine.on("error", (error) => report({ status: "error", error: error.message }));
    const info = await this.engine.init();
    if (this.disposed) return;
    report({ backend: info.backend });

    const sources = this.options.sources();
    if (!sources) throw new Error("The viewer is not mounted");
    this.camera = sources.camera;
    this.refresh();

    this.threeSync = new THREESync(this.engine, {
      scene: this.scene,
      camera: sources.camera,
      controls: sources.controls,
      // The viewer's own frame loop already updates its controls; twice
      // would double their damping.
      updateControls: false,
    });
    const { settings } = this.options.settings();
    this.loop = new RenderLoop(this.engine, {
      sync: [
        new CallbackSync(this.engine, () => this.refresh()),
        this.threeSync,
        // After THREESync, which writes the camera afresh every tick.
        new CallbackSync(this.engine, () => this.applyLens()),
      ],
      // Several samples per display frame while the view is still: the GPU stays busy.
      final: { ...renderQuality(settings), batchSamples: true },
    });
    this.applyRenderSettings(settings);
    // The shadow ground's shade: fully black reads as a hole, not a shadow.
    this.engine.display.shadowCatcherAlpha = SHADOW_ALPHA;
    // OIDN needs WebGPU; on WebGL MuTracer's own filter does the job.
    await this.loop.final.setDenoiser(
      info.backend === "webgpu"
        ? { type: "oidn", model: "standard", weightsBaseUrl: OIDN_WEIGHTS }
        : { type: "jnlm" },
    );
    if (this.disposed) return;

    this.loop.on("status", ({ status }) => report({ status }));
    this.loop.on("sample", ({ samples }) => report({ samples }));
    this.resize.observe(this.options.canvas);
    this.fit();
    this.loop.start();
  }

  /** The drawing buffer follows the canvas's size on screen, as the viewer's does. */
  private fit() {
    const canvas = this.options.canvas;
    const ratio = Math.min(window.devicePixelRatio, 2);
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    this.engine.display.setSize(width, height);
  }

  /** Brings the traced scene in step with the viewer. Runs before every conversion. */
  private refresh() {
    if (this.disposed) return;
    const sources = this.options.sources();
    if (!sources) return;
    if (this.camera && sources.camera !== this.camera) {
      // THREESync is bound to one camera object; a new projection is a new one.
      if (!this.restarting) {
        this.restarting = true;
        queueMicrotask(this.options.restart);
      }
      return;
    }

    this.applyLayers(sources.surfaces);
    const live = new Set<THREE.Mesh>();
    for (const batch of sources.batches) {
      const source = batch.mesh;
      live.add(source);
      let proxy = this.proxies.get(source);
      if (!proxy) {
        const plain = this.material(batch);
        const mesh = new THREE.Mesh(source.geometry, plain);
        mesh.matrixAutoUpdate = false;
        proxy = { mesh, plain, own: null, textured: null, inputs: [] };
        this.proxies.set(source, proxy);
        this.scene.add(mesh);
      }
      // Whatever the textured geometry is made of: the index (hiding), the
      // colours (lens, selection), the layers, the own image (decoded after
      // the batch is first drawn) and the library's layers.
      const geometry = source.geometry;
      const index = geometry.index;
      const inputs = [
        index,
        index?.version,
        (geometry.getAttribute("color") as THREE.BufferAttribute | undefined)?.version,
        (geometry.getAttribute("aSurfaceLayer") as THREE.BufferAttribute | undefined)?.version,
        batch.map,
        this.layerSource,
      ];
      if (!sameInputs(inputs, proxy.inputs)) {
        proxy.inputs = inputs;
        this.texture(proxy, batch, sources.surfaces);
      }
      const mesh = proxy.mesh;
      mesh.visible = shown(source) && (index ? index.count > 0 : true);
      if (!mesh.matrix.equals(source.matrixWorld)) {
        mesh.matrix.copy(source.matrixWorld);
        mesh.matrixWorldNeedsUpdate = true;
      }
    }
    for (const [source, proxy] of this.proxies) {
      if (live.has(source)) continue;
      this.scene.remove(proxy.mesh);
      this.disposeProxy(proxy);
      this.proxies.delete(source);
    }

    const { settings, hdri } = this.options.settings();
    this.applyRenderSettings(settings);
    this.placeGround(settings.ground);

    // The sun: a direction, so its distance is arbitrary.
    const manual = settings.sun === "manual";
    const [x, y, z] = manual ? sunDirection(settings.sunAzimuth, settings.sunElevation) : sources.sun.direction;
    this.sun.position.set(x, y, z);
    this.sun.color.setRGB(...(manual ? MANUAL_SUN_COLOUR : sources.sun.colour), THREE.LinearSRGBColorSpace);
    const strength = settings.sun === "off" ? 0 : manual ? MANUAL_SUN_STRENGTH : sources.sun.strength;
    this.sun.intensity = strength * SUN_SCALE * settings.sunStrength;
    this.sun.visible = this.sun.intensity > 0;
    this.sun.updateMatrixWorld();

    if (settings.environment === "hdri" && hdri) {
      this.scene.environment = hdri.texture;
      this.scene.environmentRotation.set(0, (settings.environmentRotation * Math.PI) / 180, 0);
      this.scene.backgroundRotation.copy(this.scene.environmentRotation);
      this.scene.environmentIntensity = settings.environmentStrength;
    } else {
      this.applySky(sources);
      this.scene.environment = this.sky;
      this.scene.environmentRotation.set(0, 0, 0);
      this.scene.backgroundRotation.set(0, 0, 0);
      this.scene.environmentIntensity = sources.skyStrength * SKY_SCALE * settings.environmentStrength;
    }

    // `viewer`: a colour. `environment`: none, so the sky or HDRI shows.
    // `transparent`: none, hidden (PNGs keep the alpha; on screen the canvas's CSS shows the viewer's colour).
    const background = new THREE.Color(sources.background);
    if (!background.equals(this.background)) this.background.copy(background);
    this.scene.background = settings.background === "viewer" ? this.background : null;
    this.scene.userData.mutracerHiddenBackground = settings.background === "transparent";

    if (sources.sectioned !== this.sectioned) {
      this.sectioned = sources.sectioned;
      this.options.report({ sectioned: sources.sectioned });
    }
  }

  /** The sky of Display → Lighting's light conditions, as an environment map. */
  private applySky(sources: PathTraceSources) {
    const skyKey = [...sources.sky, ...sources.ground].join(",");
    if (skyKey !== this.skyKey) {
      this.skyKey = skyKey;
      const texture = new THREE.DataTexture(skyPixels(sources.sky, sources.ground), 64, 32, THREE.RGBAFormat, THREE.FloatType);
      texture.mapping = THREE.EquirectangularReflectionMapping;
      texture.colorSpace = THREE.LinearSRGBColorSpace;
      texture.needsUpdate = true;
      this.sky?.dispose();
      this.sky = texture;
    }
  }

  /**
   * Grading on the display — kept samples, a new picture at once — and the
   * quality's samples and bounces on the final render. Each only when it changed.
   */
  private applyRenderSettings(settings: RenderSettings) {
    const grading = renderGrading(settings);
    const gradingKey = JSON.stringify(grading);
    if (gradingKey !== this.gradingKey) {
      this.gradingKey = gradingKey;
      Object.assign(this.engine.display, grading);
    }
    const quality = renderQuality(settings);
    const qualityKey = JSON.stringify(quality);
    if (qualityKey !== this.qualityKey) {
      this.qualityKey = qualityKey;
      if (this.loop) Object.assign(this.loop.final, quality);
      this.options.report({ maxSamples: quality.maxSamples });
    }
  }

  /**
   * The shadow ground: just under the lowest visible model, centred on them and
   * ten times their size, so their shadows land whatever the sun.
   */
  private placeGround(on: boolean) {
    this.bounds.makeEmpty();
    if (on) {
      for (const { mesh } of this.proxies.values()) {
        if (!mesh.visible) continue;
        const geometry = mesh.geometry;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        this.box.copy(geometry.boundingBox!).applyMatrix4(mesh.matrix);
        this.bounds.union(this.box);
      }
    }
    if (this.bounds.isEmpty()) {
      this.ground.visible = false;
      return;
    }
    const size = this.bounds.getSize(new THREE.Vector3());
    const centre = this.bounds.getCenter(new THREE.Vector3());
    const extent = Math.max(size.x, size.z, 10) * 10;
    const y = this.bounds.min.y - Math.max(0.005, size.y * 1e-4);
    const ground = this.ground;
    ground.visible = true;
    if (ground.position.x !== centre.x || ground.position.y !== y || ground.position.z !== centre.z || ground.scale.x !== extent) {
      ground.position.set(centre.x, y, centre.z);
      ground.scale.set(extent, 1, extent);
    }
  }

  /** Depth of field: written after THREESync, which sets the camera afresh every tick. */
  private applyLens() {
    const camera = this.engine.camera;
    const sources = this.options.sources();
    if (!camera || !sources) return;
    const { settings } = this.options.settings();
    const perspective = (sources.camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    const lens = renderLens(
      perspective ? settings : { ...settings, depthOfField: false },
      sources.camera.position.distanceTo(sources.controls.target),
    );
    camera.fStop = lens.fStop;
    camera.focusDistance = lens.focusDistance;
  }

  /** The current image as a PNG, at the canvas's size; a transparent background stays transparent. */
  async toPng(): Promise<Blob> {
    if (!this.loop) throw new Error("Render has not started");
    return this.engine.display.toBlob(this.loop.final, { type: "image/png" });
  }

  /**
   * One material per realistic-material layer, while realistic materials are
   * on: the photograph, its normal map and its roughness, tiled at the
   * texture's real size. Made again only when the viewer's layers change.
   */
  private applyLayers(surfaces: Surfaces) {
    const source = surfaces.on ? surfaces.maps : null;
    if (source === this.layerSource) return;
    this.disposeLayers();
    this.layerSource = source;
    if (!source) return;
    const colour = source.image as { data: Uint8Array; width: number; depth: number };
    const relief = surfaces.detail.image as { data: Uint8Array; width: number; depth: number };
    const size = colour.width;
    const reliefSize = relief.width;
    // The empty array (realistic materials on, nothing chosen yet) is 1 × 1.
    if (size <= 1 || !colour.data) return;
    const layers = Math.min(colour.depth, surfaces.scale.length);
    for (let layer = 0; layer < layers; layer += 1) {
      const tile = surfaces.scale[layer];
      const pixels = colour.data.subarray(layer * size * size * 4, (layer + 1) * size * size * 4);
      const material = new THREE.MeshStandardMaterial({
        vertexColors: true,
        metalness: 0,
        roughness: 1,
        side: THREE.DoubleSide,
        map: canvasTexture(pixels, size, THREE.SRGBColorSpace, tile),
      });
      if (relief.data && reliefSize > 1 && layer < relief.depth) {
        const detail = relief.data.subarray(
          layer * reliefSize * reliefSize * 4,
          (layer + 1) * reliefSize * reliefSize * 4,
        );
        const maps = reliefPixels(detail);
        material.normalMap = canvasTexture(maps.normal, reliefSize, THREE.NoColorSpace, tile);
        material.roughnessMap = canvasTexture(maps.roughness, reliefSize, THREE.NoColorSpace, tile);
      } else {
        material.roughness = 0.9;
      }
      this.layerMaterials.push(material);
    }
  }

  private disposeLayers() {
    for (const material of this.layerMaterials) {
      material.map?.dispose();
      material.normalMap?.dispose();
      material.roughnessMap?.dispose();
      material.dispose();
    }
    this.layerMaterials = [];
  }

  /**
   * The proxy's geometry and materials for what its batch draws now: the
   * batch's own geometry and its plain material when nothing is textured,
   * else a textured geometry. When only the colours changed (a selection
   * elsewhere repaints every batch), the colours are written into the
   * geometry already traced, so the tracer does not rebuild its structures.
   */
  private texture(proxy: Proxy, batch: Batch, surfaces: Surfaces) {
    const source = batch.mesh.geometry;
    const position = source.getAttribute("position");
    const colours = source.getAttribute("color");
    const layerAttribute = source.getAttribute("aSurfaceLayer");
    const uv = source.getAttribute("uv");
    const ownImage = batch.map && uv ? batch.map : null;
    const layerCount = batch.transparent ? 0 : this.layerMaterials.length;
    const layers = layerAttribute?.array as ArrayLike<number> | undefined;
    const vertexCount = position?.count ?? 0;

    if (ownImage && proxy.own?.map !== ownImage) {
      proxy.own?.dispose();
      proxy.own = proxy.plain.clone();
      proxy.own.map = ownImage;
    } else if (!ownImage && proxy.own) {
      proxy.own.dispose();
      proxy.own = null;
    }

    let draws = false;
    if (layers && colours && vertexCount > 0) {
      for (let i = 0; i < layers.length && !draws; i += 1) {
        const layer = Math.round(layers[i]);
        draws = (layer === OWN_TEXTURE_LAYER && ownImage !== null) || (layer > 0 && layer <= layerCount);
      }
    }
    if (!draws) {
      this.untexture(proxy);
      proxy.mesh.geometry = source;
      proxy.mesh.material = proxy.plain;
      return;
    }

    const index = source.index?.array as ArrayLike<number> | undefined;
    const grouped = groupTriangles(index ?? null, layers!, vertexCount, layerCount);
    const groups = grouped.groups;
    const means = surfaces.mean.slice(0, layerCount).map((m) => [m.x, m.y, m.z] as const);
    // The own layer draws plain colour while its image is not decoded yet.
    const tint = tintColours(colours!.array as ArrayLike<number>, layers!, vertexCount, means, surfaces.pull, ownImage !== null);

    const existing = proxy.textured;
    if (
      existing &&
      existing.layerCount === layerCount &&
      existing.groups.length === groups.length &&
      existing.groups.every((g, i) => g.layer === groups[i].layer && g.start === groups[i].start && g.count === groups[i].count) &&
      sameArray(existing.geometry.index!.array as Uint32Array, grouped.index)
    ) {
      const colour = existing.geometry.getAttribute("color") as THREE.BufferAttribute;
      if (!sameArray(colour.array as Float32Array, tint)) {
        (colour.array as Float32Array).set(tint);
        colour.needsUpdate = true;
      }
      proxy.mesh.material = this.groupMaterials(proxy, groups);
      return;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", position);
    const normal = source.getAttribute("normal");
    if (normal) geometry.setAttribute("normal", normal);
    // The model's own image has its coordinates; library textures are projected.
    const projected = layerCount > 0 && groups.some((g) => g.layer > 0);
    geometry.setAttribute(
      "uv",
      ownImage && !projected ? uv! : new THREE.BufferAttribute(boxUvs(position.array as ArrayLike<number>, grouped.index, vertexCount), 2),
    );
    geometry.setAttribute("color", new THREE.BufferAttribute(tint, 3));
    geometry.setIndex(new THREE.BufferAttribute(grouped.index, 1));
    groups.forEach((group, i) => geometry.addGroup(group.start, group.count, i));
    if (!source.boundingBox) source.computeBoundingBox();
    if (!source.boundingSphere) source.computeBoundingSphere();
    geometry.boundingBox = source.boundingBox!.clone();
    geometry.boundingSphere = source.boundingSphere!.clone();

    this.untexture(proxy);
    proxy.textured = { geometry, groups, layerCount };
    proxy.mesh.geometry = geometry;
    proxy.mesh.material = this.groupMaterials(proxy, groups);
  }

  /** A group's material: its library layer's, the own image's, or the plain one. */
  private groupMaterials(proxy: Proxy, groups: TriangleGroup[]): THREE.Material[] {
    return groups.map((group) =>
      group.layer > 0
        ? this.layerMaterials[group.layer - 1] ?? proxy.plain
        : group.layer === OWN_TEXTURE_LAYER
          ? proxy.own ?? proxy.plain
          : proxy.plain,
    );
  }

  /** Drop the textured geometry; the attributes it shares stay the batch's. */
  private untexture(proxy: Proxy) {
    if (!proxy.textured) return;
    proxy.textured.geometry.dispose();
    proxy.textured = null;
  }

  private disposeProxy(proxy: Proxy) {
    this.untexture(proxy);
    proxy.plain.dispose();
    proxy.own?.dispose();
  }

  /** A batch's material for the tracer: its colours, matte, or glass with its own opacity. */
  private material(batch: Batch): THREE.MeshStandardMaterial {
    const colours = batch.mesh.geometry.getAttribute("color");
    const opacity = batch.transparent && colours ? meanAlpha(colours.array as ArrayLike<number>) : 1;
    return new THREE.MeshStandardMaterial({
      vertexColors: true,
      metalness: 0,
      roughness: batch.transparent ? 0.05 : 0.9,
      // IFC winding is unreliable: both faces, as the raster view draws them.
      side: THREE.DoubleSide,
      transparent: batch.transparent,
      opacity,
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.resize.disconnect();
    this.loop?.stop();
    this.loop?.dispose();
    this.threeSync?.dispose();
    this.engine.dispose();
    for (const proxy of this.proxies.values()) this.disposeProxy(proxy);
    this.proxies.clear();
    this.disposeLayers();
    this.sky?.dispose();
    this.ground.geometry.dispose();
    (this.ground.material as THREE.Material).dispose();
  }
}
