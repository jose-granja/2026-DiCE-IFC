import * as THREE from "three";
import type { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { describe, expect, it } from "vitest";

import { OwnedLines } from "../owned-lines";

/** Two segments along x at z = 0 (owner 7) and z = −2 (owner 9). */
function lines(width?: number) {
  const positions = new Float32Array([0, 0, 0, 4, 0, 0, 0, 0, -2, 4, 0, -2]);
  return new OwnedLines(positions, new Uint32Array([7, 7, 9, 9]), [], "test", {}, width);
}

function drawnStarts(owned: OwnedLines): number[] {
  const start = owned.object.geometry.getAttribute("instanceStart") as THREE.InterleavedBufferAttribute;
  return Array.from({ length: start.count }, (_, i) => start.getZ(i));
}

function rayDown(x: number, z: number) {
  const raycaster = new THREE.Raycaster(new THREE.Vector3(x, 10, z), new THREE.Vector3(0, -1, 0));
  raycaster.params.Line = { threshold: 0.25 };
  return raycaster;
}

describe("OwnedLines", () => {
  it("draws at the width asked for, and changes it in place", () => {
    const owned = lines(3);
    expect((owned.object.material as LineMaterial).linewidth).toBe(3);
    owned.setWidth(1.5);
    expect(owned.width).toBe(1.5);
  });

  it("draws only visible owners, and picks only those", () => {
    const owned = lines();
    owned.object.updateMatrixWorld(true);
    expect(drawnStarts(owned)).toEqual([0, -2]);

    owned.setVisibility((id) => id === 9);
    expect(drawnStarts(owned)).toEqual([-2]);
    expect(rayDown(2, 0).intersectObject(owned.pickTarget, false)).toHaveLength(0);
    const [hit] = rayDown(2, -2.1).intersectObject(owned.pickTarget, false);
    expect(owned.ownerOf(hit)).toBe(9);
  });

  it("colours each owner's vertices", () => {
    const owned = lines();
    owned.paint(new Map([[9, new THREE.Color(1, 0, 0)]]), new THREE.Color(0, 0, 1));
    const colour = owned.object.geometry.getAttribute("instanceColorStart") as THREE.InterleavedBufferAttribute;
    expect([colour.getX(0), colour.getY(0), colour.getZ(0)]).toEqual([0, 0, 1]);
    expect([colour.getX(1), colour.getY(1), colour.getZ(1)]).toEqual([1, 0, 0]);
  });
});
