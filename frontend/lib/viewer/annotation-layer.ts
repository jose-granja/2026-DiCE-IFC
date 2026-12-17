/**
 * A model's `IfcAnnotation` curves and labels in the 3D view, as on
 * ifclite.com: thin lines at the annotation's height, and labels that face
 * the camera at their insertion point, sized in metres so they scale with the
 * model like a drawing's text. Their fill areas are ordinary meshes and are
 * drawn with the model.
 *
 * Owned by the model's scene group, so placement, model visibility and
 * removal apply to it as to the meshes. The renderer forwards per-element
 * visibility, selection and colours (`setVisibility`, `paint`), section
 * planes (the shared `clipPlanes` array) and the backdrop (`setDark`).
 */
import * as THREE from "three";

import type { AnnotationGeometry, AnnotationText } from "@/lib/ifc/types";

import { DEFAULT_ANNOTATION_LINE_WIDTH } from "./annotation-line-width";
import { OwnedLines } from "./owned-lines";

/**
 * Raised off the plane they lie on, which is usually a slab's top or the
 * annotation's own fill: coplanar lines and surfaces fight for the same depth
 * and flicker. Two centimetres reads as "on the floor" at any building scale.
 */
export const LIFT = 0.02;

/** Lines and text on a dark backdrop, and on a light one (Tokyo Night). */
const INK = { dark: new THREE.Color("#c0caf5"), light: new THREE.Color("#1a1b26") };
const HALO = { dark: "#1a1b26", light: "#ffffff" };

/** Canvas pixels per text line: enough to stay sharp when zoomed in on a label. */
const FONT_PX = 64;
const HALO_PX = 8;

type Label = { sprite: THREE.Sprite; text: AnnotationText; material: THREE.SpriteMaterial };

export class AnnotationLayer {
  readonly object = new THREE.Group();
  private lines: OwnedLines | null = null;
  private labels: Label[] = [];
  private dark = true;
  private ink = INK.dark;
  private paintState: { colours: ReadonlyMap<number, THREE.Color> } = { colours: new Map() };

  constructor(
    annotations: AnnotationGeometry,
    private clipPlanes: THREE.Plane[],
    dark: boolean,
    lineWidth = DEFAULT_ANNOTATION_LINE_WIDTH,
  ) {
    this.object.name = "ifc-annotations";
    this.object.position.y = LIFT;
    this.dark = dark;
    this.ink = dark ? INK.dark : INK.light;

    if (annotations.lines.length > 0) {
      this.lines = new OwnedLines(annotations.lines, annotations.lineOwners, clipPlanes, "ifc-annotation-lines", {}, lineWidth);
      this.object.add(this.lines.object);
    }

    for (const text of annotations.texts) {
      const material = new THREE.SpriteMaterial({
        transparent: true,
        depthWrite: false,
        clippingPlanes: clipPlanes,
        toneMapped: false,
      });
      const sprite = new THREE.Sprite(material);
      sprite.name = "ifc-annotation-text";
      sprite.position.set(...text.position);
      sprite.userData.expressId = text.expressId;
      this.object.add(sprite);
      this.labels.push({ sprite, text, material });
    }
    this.paint(new Map());
  }

  /** Segments drawn, hidden ones included. */
  get lineCount(): number {
    return this.lines?.segmentCount ?? 0;
  }

  get labelCount(): number {
    return this.labels.length;
  }

  /** Line width in CSS pixels, from the Display settings. */
  setLineWidth(width: number) {
    this.lines?.setWidth(width);
  }

  /** Show only what `isVisible` accepts, as the model's batches do. */
  setVisibility(isVisible: (expressId: number) => boolean) {
    this.lines?.setVisibility(isVisible);
    for (const label of this.labels) label.sprite.visible = isVisible(label.text.expressId);
  }

  /**
   * Colour each element: `colours` for the ones painted over (selection,
   * highlights, a lens), the backdrop's ink — or the model's own text colour —
   * for the rest.
   */
  paint(colours: ReadonlyMap<number, THREE.Color>) {
    this.paintState = { colours };
    this.lines?.paint(colours, this.ink);
    for (const label of this.labels) {
      const override = colours.get(label.text.expressId);
      const own = label.text.colour;
      const fill = override
        ? `#${override.getHexString(THREE.SRGBColorSpace)}`
        : own
          ? `#${new THREE.Color(own[0], own[1], own[2]).getHexString(THREE.SRGBColorSpace)}`
          : `#${this.ink.getHexString(THREE.SRGBColorSpace)}`;
      this.drawLabel(label, fill);
    }
  }

  /** Follow the viewport's backdrop: light ink on dark, dark ink on light. */
  setDark(dark: boolean) {
    if (dark === this.dark) return;
    this.dark = dark;
    this.ink = dark ? INK.dark : INK.light;
    this.paint(this.paintState.colours);
  }

  /**
   * The nearest annotation under the ray, within `threshold` world units of a
   * line, or on a label. `isClipped` drops hits a section plane cuts away.
   */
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
    for (const label of this.labels) if (label.sprite.visible && label.sprite.material.map) targets.push(label.sprite);
    const hits = raycaster.intersectObjects(targets, false);
    raycaster.params.Line = { ...raycaster.params.Line, threshold: previous };
    for (const hit of hits) {
      if (isClipped(hit.point)) continue;
      if (this.lines && hit.object === this.lines.pickTarget) {
        const owner = this.lines.ownerOf(hit);
        if (owner === undefined) continue;
        return { expressId: owner, distance: hit.distance };
      }
      return { expressId: hit.object.userData.expressId as number, distance: hit.distance };
    }
    return null;
  }

  dispose() {
    this.lines?.dispose();
    for (const label of this.labels) {
      label.material.map?.dispose();
      label.material.dispose();
    }
    this.labels = [];
    this.object.clear();
  }

  /** Redraw a label's texture in `fill`, keeping the sprite's size and anchor. */
  private drawLabel(label: Label, fill: string) {
    if (label.sprite.userData.fill === fill) return;
    label.sprite.userData.fill = fill;
    const canvas = renderText(label.text.content, fill, this.dark ? HALO.dark : HALO.light);
    if (!canvas) return;
    label.material.map?.dispose();
    const texture = new THREE.CanvasTexture(canvas.canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    label.material.map = texture;
    label.material.needsUpdate = true;

    const metresPerPixel = label.text.height / FONT_PX;
    label.sprite.scale.set(canvas.canvas.width * metresPerPixel, canvas.canvas.height * metresPerPixel, 1);
    const [ax, ay] = anchor(label.text.alignment);
    // The insertion point is a corner (or middle) of the text, not of its halo.
    label.sprite.center.set(
      (canvas.pad + ax * canvas.textWidth) / canvas.canvas.width,
      (canvas.pad + ay * canvas.textHeight) / canvas.canvas.height,
    );
  }
}

/**
 * IFC `BoxAlignment` → the label's anchor as fractions of its box, from its
 * bottom-left: `top-left` is (0, 1), `center` (0.5, 0.5). IFC's default is
 * `bottom-left`.
 */
export function anchor(alignment: string): [number, number] {
  const words = alignment.toLowerCase().split(/[-_\s]+/);
  const x = words.includes("left") ? 0 : words.includes("right") ? 1 : words.includes("center") || words.includes("middle") ? 0.5 : 0;
  const y = words.includes("bottom") ? 0 : words.includes("top") ? 1 : words.includes("center") || words.includes("middle") ? 0.5 : 0;
  return [x, y];
}

function renderText(content: string, fill: string, halo: string) {
  if (typeof document === "undefined") return null;
  const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return null;
  const font = `500 ${FONT_PX}px ui-sans-serif, system-ui, sans-serif`;
  context.font = font;
  const lineHeight = Math.round(FONT_PX * 1.2);
  const textWidth = Math.ceil(Math.max(...lines.map((line) => context.measureText(line).width)));
  const textHeight = lineHeight * (lines.length - 1) + FONT_PX;
  const pad = HALO_PX;
  canvas.width = textWidth + pad * 2;
  canvas.height = textHeight + pad * 2;
  // Resizing the canvas resets its state.
  context.font = font;
  context.textBaseline = "alphabetic";
  context.lineJoin = "round";
  context.lineWidth = HALO_PX;
  context.strokeStyle = halo;
  context.fillStyle = fill;
  lines.forEach((line, i) => {
    // Baseline of each line; descenders run into the bottom padding.
    const y = pad + i * lineHeight + FONT_PX * 0.8;
    context.strokeText(line, pad, y);
    context.fillText(line, pad, y);
  });
  return { canvas, pad, textWidth, textHeight };
}
