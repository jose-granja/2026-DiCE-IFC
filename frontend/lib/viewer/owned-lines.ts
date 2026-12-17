/**
 * Line segments that belong to IFC elements, two vertices per segment, each
 * vertex tagged with its owner: what the annotation and grid layers draw.
 * Hiding filters segments by owner; colouring is per vertex; a ray hit maps
 * back to its owner.
 *
 * Drawn as three's screen-space "fat" lines (`LineSegments2`), because WebGL
 * draws an ordinary line one pixel wide whatever `linewidth` says, so a
 * width setting would do nothing. Picked on a hidden one-pixel copy instead:
 * the fat line's own raycast only hits within its drawn width, and a thin
 * line must still be clickable from a few pixels away.
 */
import * as THREE from "three";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";

import { DEFAULT_ANNOTATION_LINE_WIDTH } from "./annotation-line-width";

export type LineStyle = {
  /** Dashed along the line, in metres, as a drawing's grid line is. */
  dash?: { size: number; gap: number };
};


export class OwnedLines {
  /** What is drawn. */
  readonly object: LineSegments2;
  /** What is picked: never drawn, but placed with the drawn lines. */
  private readonly pickProxy: THREE.LineSegments;
  private readonly colours: Float32Array;
  /** Segments shown, by index. */
  private shown: Uint32Array;

  constructor(
    private positions: Float32Array,
    private owners: Uint32Array,
    clipPlanes: THREE.Plane[],
    name: string,
    private style: LineStyle = {},
    width = DEFAULT_ANNOTATION_LINE_WIDTH,
  ) {
    const segments = owners.length / 2;
    this.colours = new Float32Array(positions.length);
    this.shown = sequence(segments);

    const material = new LineMaterial({
      vertexColors: true,
      linewidth: width,
      worldUnits: false,
      clippingPlanes: clipPlanes,
      toneMapped: false,
      dashed: style.dash !== undefined,
      dashSize: style.dash?.size ?? 1,
      gapSize: style.dash?.gap ?? 1,
    });
    this.object = new LineSegments2(new LineSegmentsGeometry(), material);
    this.object.name = name;
    // Shadows are cast by solids; a line has no thickness.
    this.object.castShadow = false;
    this.rebuild();

    const proxy = new THREE.BufferGeometry();
    proxy.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    proxy.setIndex(new THREE.BufferAttribute(sequence(segments * 2), 1));
    proxy.computeBoundingSphere();
    this.pickProxy = new THREE.LineSegments(proxy, new THREE.LineBasicMaterial());
    this.pickProxy.name = `${name}-pick`;
    this.pickProxy.visible = false;
    this.object.add(this.pickProxy);
  }

  /** Segments drawn, hidden ones included. */
  get segmentCount(): number {
    return this.owners.length / 2;
  }

  get width(): number {
    return (this.object.material as LineMaterial).linewidth;
  }

  setWidth(width: number) {
    (this.object.material as LineMaterial).linewidth = width;
  }

  /** Keep only the segments of owners `isVisible` accepts. */
  setVisibility(isVisible: (expressId: number) => boolean) {
    const kept: number[] = [];
    const vertices: number[] = [];
    for (let segment = 0; segment < this.owners.length / 2; segment++) {
      if (!isVisible(this.owners[segment * 2])) continue;
      kept.push(segment);
      vertices.push(segment * 2, segment * 2 + 1);
    }
    this.shown = new Uint32Array(kept);
    this.pickProxy.geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(vertices), 1));
    this.rebuild();
  }

  /** `colours` for the owners painted over, `ink` for the rest. */
  paint(colours: ReadonlyMap<number, THREE.Color>, ink: THREE.Color) {
    for (let v = 0; v < this.owners.length; v++) {
      const colour = colours.get(this.owners[v]) ?? ink;
      this.colours[v * 3] = colour.r;
      this.colours[v * 3 + 1] = colour.g;
      this.colours[v * 3 + 2] = colour.b;
    }
    this.rebuild();
  }

  /** The lines to test a ray against: the hidden one-pixel copy. */
  get pickTarget(): THREE.Object3D {
    return this.pickProxy;
  }

  /** The owner of a ray hit on `pickTarget`, if it is one. */
  ownerOf(hit: THREE.Intersection): number | undefined {
    if (hit.object !== this.pickProxy || hit.index === undefined) return undefined;
    // `index` is the segment's first vertex in the live (filtered) index.
    return this.owners[this.pickProxy.geometry.index!.getX(hit.index)];
  }

  dispose() {
    this.object.geometry.dispose();
    (this.object.material as THREE.Material).dispose();
    this.pickProxy.geometry.dispose();
    (this.pickProxy.material as THREE.Material).dispose();
  }

  /**
   * Upload the shown segments with their colours. A fresh geometry each
   * time: replacing a `LineSegmentsGeometry`'s attributes in place would
   * leave the old GPU buffers behind.
   */
  private rebuild() {
    const count = this.shown.length;
    const positions = new Float32Array(count * 6);
    const colours = new Float32Array(count * 6);
    for (let i = 0; i < count; i++) {
      const from = this.shown[i] * 6;
      positions.set(this.positions.subarray(from, from + 6), i * 6);
      colours.set(this.colours.subarray(from, from + 6), i * 6);
    }
    const geometry = new LineSegmentsGeometry();
    geometry.setPositions(positions);
    geometry.setColors(colours);
    const previous = this.object.geometry;
    this.object.geometry = geometry;
    previous.dispose();
    if (this.style.dash) this.object.computeLineDistances();
  }
}

function sequence(count: number): Uint32Array {
  const indices = new Uint32Array(count);
  for (let i = 0; i < count; i++) indices[i] = i;
  return indices;
}
