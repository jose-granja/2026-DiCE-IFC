/**
 * A model's `IfcGrid`s in the 3D view, as on ifclite.com: each axis a thin
 * line at the grid's height, dashed as a drawing's grid line is, and its tag
 * in a bubble just past each end. A bubble keeps one size on screen, however
 * near or far, so the tags stay readable over a whole site; it is placed one
 * radius past the axis's end every frame, so it touches the line at any zoom.
 *
 * Owned by the model's scene group, like the annotation layer, and driven by
 * the renderer the same way: per-element visibility and colours by the
 * owning `IfcGrid`, section planes, and the backdrop.
 */
import * as THREE from "three";

import type { GridGeometry, GridTag } from "@/lib/ifc/types";

import { LIFT } from "./annotation-layer";
import { DEFAULT_ANNOTATION_LINE_WIDTH } from "./annotation-line-width";
import { OwnedLines } from "./owned-lines";

/** Grid lines and tags on a dark backdrop, and on a light one (Tokyo Night red). */
const INK = { dark: new THREE.Color("#f7768e"), light: new THREE.Color("#c53b53") };
const PAPER = { dark: "#1a1b26", light: "#ffffff" };

/** Dash and gap, metres. */
const DASH = { size: 0.9, gap: 0.3 };

/** A bubble's diameter on screen, CSS pixels, and the canvas it is drawn on. */
const BUBBLE_PX = 26;
const CANVAS_PX = 128;
/** Space between the axis's end and its bubble, CSS pixels. */
const GAP_PX = 2;

type Bubble = { sprite: THREE.Sprite; tag: GridTag; material: THREE.SpriteMaterial };

const scratch = {
  size: new THREE.Vector2(),
  world: new THREE.Vector3(),
  view: new THREE.Vector3(),
  scale: new THREE.Vector3(),
};

export class GridLayer {
  readonly object = new THREE.Group();
  private lines: OwnedLines | null = null;
  private bubbles: Bubble[] = [];
  private dark: boolean;
  private ink: THREE.Color;
  private colours: ReadonlyMap<number, THREE.Color> = new Map();

  constructor(grids: GridGeometry, clipPlanes: THREE.Plane[], dark: boolean, lineWidth = DEFAULT_ANNOTATION_LINE_WIDTH) {
    this.object.name = "ifc-grids";
    this.object.position.y = LIFT;
    this.dark = dark;
    this.ink = dark ? INK.dark : INK.light;

    if (grids.lines.length > 0) {
      this.lines = new OwnedLines(grids.lines, grids.lineOwners, clipPlanes, "ifc-grid-lines", { dash: DASH }, lineWidth);
      this.object.add(this.lines.object);
    }

    for (const tag of grids.tags) {
      const material = new THREE.SpriteMaterial({
        transparent: true,
        depthWrite: false,
        clippingPlanes: clipPlanes,
        toneMapped: false,
      });
      const sprite = new THREE.Sprite(material);
      sprite.name = "ifc-grid-tag";
      sprite.userData.expressId = tag.expressId;
      sprite.position.set(...tag.end);
      sprite.onBeforeRender = (renderer, _scene, camera) => this.fitToScreen(sprite, tag, renderer, camera);
      // Culled before it is sized for the frame, so the test would use the last frame's size.
      sprite.frustumCulled = false;
      this.object.add(sprite);
      this.bubbles.push({ sprite, tag, material });
    }
    this.paint(new Map());
  }

  get lineCount(): number {
    return this.lines?.segmentCount ?? 0;
  }

  get tagCount(): number {
    return this.bubbles.length;
  }

  /** Line width in CSS pixels, from the Display settings. */
  setLineWidth(width: number) {
    this.lines?.setWidth(width);
  }

  setVisibility(isVisible: (expressId: number) => boolean) {
    this.lines?.setVisibility(isVisible);
    for (const bubble of this.bubbles) bubble.sprite.visible = isVisible(bubble.tag.expressId);
  }

  /** `colours` for the grids painted over (selection, highlights, a lens), the ink for the rest. */
  paint(colours: ReadonlyMap<number, THREE.Color>) {
    this.colours = colours;
    this.lines?.paint(colours, this.ink);
    for (const bubble of this.bubbles) {
      const colour = colours.get(bubble.tag.expressId) ?? this.ink;
      this.drawBubble(bubble, `#${colour.getHexString(THREE.SRGBColorSpace)}`);
    }
  }

  setDark(dark: boolean) {
    if (dark === this.dark) return;
    this.dark = dark;
    this.ink = dark ? INK.dark : INK.light;
    for (const bubble of this.bubbles) bubble.sprite.userData.fill = undefined;
    this.paint(this.colours);
  }

  /** The nearest grid under the ray: within `threshold` of a line, or on a bubble. */
  raycast(
    raycaster: THREE.Raycaster,
    threshold: number,
    isClipped: (point: THREE.Vector3) => boolean,
  ): { expressId: number; distance: number } | null {
    if (!this.object.visible) return null;
    const previous = raycaster.params.Line?.threshold ?? 1;
    raycaster.params.Line = { ...raycaster.params.Line, threshold };
    const targets: THREE.Object3D[] = [];
    if (this.lines) targets.push(this.lines.pickTarget);
    for (const bubble of this.bubbles) if (bubble.sprite.visible && bubble.material.map) targets.push(bubble.sprite);
    const hits = raycaster.intersectObjects(targets, false);
    raycaster.params.Line = { ...raycaster.params.Line, threshold: previous };
    for (const hit of hits) {
      if (isClipped(hit.point)) continue;
      const owner = this.lines?.ownerOf(hit) ?? (hit.object.userData.expressId as number | undefined);
      if (owner !== undefined) return { expressId: owner, distance: hit.distance };
    }
    return null;
  }

  dispose() {
    this.lines?.dispose();
    for (const bubble of this.bubbles) {
      bubble.material.map?.dispose();
      bubble.material.dispose();
    }
    this.bubbles = [];
    this.object.clear();
  }

  /**
   * Size the bubble to `BUBBLE_PX` for this camera and put it one radius past
   * the axis's end. Runs as the sprite is drawn, after the scene's matrices
   * were updated, so it updates its own.
   */
  private fitToScreen(sprite: THREE.Sprite, tag: GridTag, renderer: THREE.WebGLRenderer, camera: THREE.Camera) {
    const height = renderer.getSize(scratch.size).y;
    if (height <= 0) return;
    // Metres per CSS pixel at the axis's end, in the group's own units (the
    // model's placement may scale it). The scene's matrices are current.
    scratch.world.set(...tag.end).applyMatrix4(this.object.matrixWorld);
    let perPixel: number;
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const perspective = camera as THREE.PerspectiveCamera;
      const depth = -scratch.view.copy(scratch.world).applyMatrix4(camera.matrixWorldInverse).z;
      perPixel = (2 * Math.max(depth, perspective.near) * Math.tan(THREE.MathUtils.degToRad(perspective.fov) / 2))
        / (height * perspective.zoom);
    } else if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
      const ortho = camera as THREE.OrthographicCamera;
      perPixel = (ortho.top - ortho.bottom) / (height * ortho.zoom);
    } else {
      return;
    }
    perPixel /= this.object.getWorldScale(scratch.scale).x || 1;

    const diameter = BUBBLE_PX * perPixel;
    const offset = (BUBBLE_PX / 2 + GAP_PX) * perPixel;
    sprite.scale.set(diameter, diameter, 1);
    sprite.position.set(
      tag.end[0] + tag.direction[0] * offset,
      tag.end[1] + tag.direction[1] * offset,
      tag.end[2] + tag.direction[2] * offset,
    );
    // three works out the model-view matrix from this right after.
    sprite.updateMatrixWorld();
  }

  /** Redraw a bubble's texture with `ink` for its ring and tag. */
  private drawBubble(bubble: Bubble, ink: string) {
    if (bubble.sprite.userData.fill === ink) return;
    bubble.sprite.userData.fill = ink;
    const canvas = renderBubble(bubble.tag.label, ink, this.dark ? PAPER.dark : PAPER.light);
    if (!canvas) return;
    bubble.material.map?.dispose();
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    bubble.material.map = texture;
    bubble.material.needsUpdate = true;
  }
}

function renderBubble(label: string, ink: string, paper: string): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = CANVAS_PX;
  canvas.height = CANVAS_PX;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const middle = CANVAS_PX / 2;
  const ring = CANVAS_PX * 0.06;
  context.beginPath();
  context.arc(middle, middle, middle - ring, 0, Math.PI * 2);
  context.fillStyle = paper;
  context.fill();
  context.lineWidth = ring;
  context.strokeStyle = ink;
  context.stroke();

  // As large as fits inside the ring: a long tag gets a smaller font.
  const inner = (middle - ring * 1.5) * 2 * 0.8;
  let font = CANVAS_PX * 0.5;
  context.font = `600 ${font}px ui-sans-serif, system-ui, sans-serif`;
  const width = context.measureText(label).width;
  if (width > inner) {
    font *= inner / width;
    context.font = `600 ${font}px ui-sans-serif, system-ui, sans-serif`;
  }
  context.fillStyle = ink;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(label, middle, middle + font * 0.05);
  return canvas;
}
