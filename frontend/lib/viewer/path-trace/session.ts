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
 * standard material in place of the viewer's patched one (edge lines and
 * triplanar textures are shader code the tracer cannot run). MuTracer's
 * three.js adapter (`THREESync`) converts it and follows edits: a rebuilt
 * index (hiding, isolating) and the colour attribute (lens, selection) are
 * picked up from the shared geometry. `ProxySync` runs first on every tick and
 * keeps the proxies' membership, visibility and placement in step with the
 * viewer, and the sun, sky, backdrop and exposure with the display settings.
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
  private proxies = new Map<THREE.Mesh, THREE.Mesh>();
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

    const live = new Set<THREE.Mesh>();
    for (const batch of sources.batches) {
      const source = batch.mesh;
      live.add(source);
      let proxy = this.proxies.get(source);
      if (!proxy) {
        proxy = new THREE.Mesh(source.geometry, this.material(batch));
        proxy.matrixAutoUpdate = false;
        this.proxies.set(source, proxy);
        this.scene.add(proxy);
      }
      const material = proxy.material as THREE.MeshStandardMaterial;
      // The model's own image is decoded after its batch is drawn.
      if (material.map !== batch.map) {
        material.map = batch.map;
        material.needsUpdate = true;
      }
      if (proxy.geometry !== source.geometry) proxy.geometry = source.geometry;
      const index = source.geometry.index;
      proxy.visible = shown(source) && (index ? index.count > 0 : true);
      if (!proxy.matrix.equals(source.matrixWorld)) {
        proxy.matrix.copy(source.matrixWorld);
        proxy.matrixWorldNeedsUpdate = true;
      }
    }
    for (const [source, proxy] of this.proxies) {
      if (live.has(source)) continue;
      this.scene.remove(proxy);
      (proxy.material as THREE.Material).dispose();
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
      for (const proxy of this.proxies.values()) {
        if (!proxy.visible) continue;
        const geometry = proxy.geometry;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        this.box.copy(geometry.boundingBox!).applyMatrix4(proxy.matrix);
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

  /** A batch's material for the tracer: its colours, matte, or glass with its own opacity. */
  private material(batch: PathTraceSources["batches"][number]): THREE.MeshStandardMaterial {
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
      map: batch.map,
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
    for (const proxy of this.proxies.values()) (proxy.material as THREE.Material).dispose();
    this.proxies.clear();
    this.sky?.dispose();
    this.ground.geometry.dispose();
    (this.ground.material as THREE.Material).dispose();
  }
}
