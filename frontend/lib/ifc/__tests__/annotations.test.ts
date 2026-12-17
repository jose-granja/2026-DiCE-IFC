import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { annotationOwners, collectAnnotations, type SymbolicCollectionLike } from "../annotations";
import { ifcLiteAdapter } from "../ifc-lite-adapter";

const FIXTURE = path.resolve(__dirname, "../../../fixtures/ifc/annotations-ifc4.ifc");

async function geometryOf(bytes: Uint8Array, name: string) {
  const model = await ifcLiteAdapter.loadModel({
    name,
    bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  });
  try {
    return await ifcLiteAdapter.getGeometry(model.id);
  } finally {
    await ifcLiteAdapter.unloadModel(model.id);
  }
}

/** Pairs of render-space points, rounded to the millimetre. */
function segments(lines: Float32Array): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < lines.length; i += 6) {
    out.push(Array.from(lines.subarray(i, i + 6), (v) => Math.round(v * 1000) / 1000 + 0));
  }
  return out;
}

describe("IfcAnnotation curves and text", () => {
  it("reads a leader, a circle and a label at the storey, in the wall's frame", async () => {
    const geometry = await geometryOf(new Uint8Array(await readFile(FIXTURE)), "annotations-ifc4.ifc");
    const annotations = geometry.annotations!;

    // The fill area is a mesh, as before: not drawn twice.
    expect(geometry.meshes.filter((mesh) => mesh.type === "IfcAnnotation")).toHaveLength(1);

    // The leader: IFC (10,19)→(14,19)→(14,18) on the storey at +3 m is
    // render (x, 3, −y), where the wall at IFC y = 20 is at render z = −20.
    const leader = segments(annotations.lines).slice(0, 2);
    expect(leader).toEqual([
      [10, 3, -19, 14, 3, -19],
      [14, 3, -19, 14, 3, -18],
    ]);
    // The 0.5 m circle round IFC (3, 0.5), closed.
    const circle = segments(annotations.lines).slice(2);
    expect(circle.length).toBeGreaterThanOrEqual(32);
    for (const [x, y, z] of circle) {
      expect(y).toBe(3);
      expect(Math.hypot(x - 3, z + 0.5)).toBeCloseTo(0.5, 2); // rounded to the mm above
    }
    expect(new Set(annotations.lineOwners)).toEqual(new Set([83, 123]));

    expect(annotations.texts).toEqual([
      expect.objectContaining({ expressId: 83, content: "Wall 4.00", position: [11, 3, -18.5] }),
    ]);
    expect(annotationOwners(annotations)).toEqual(new Set([83, 123]));
  });

  it("stays on the model when the engine re-bases large coordinates", async () => {
    // The same file with the site 500 km east and 4 600 km north.
    const text = (await readFile(FIXTURE, "utf8"))
      .replace("#40= IFCAXIS2PLACEMENT3D(#10,$,$);\n#41= IFCLOCALPLACEMENT($,#40);",
        "#40= IFCAXIS2PLACEMENT3D(#10,$,$);\n#9= IFCCARTESIANPOINT((500000.,4600000.,100.));\n#39= IFCAXIS2PLACEMENT3D(#9,$,$);\n#41= IFCLOCALPLACEMENT($,#39);");
    expect(text).toContain("#39=");
    const geometry = await geometryOf(new TextEncoder().encode(text), "annotations-far.ifc");
    expect(geometry.coordinates.hasLargeCoordinates).toBe(true);

    const wall = geometry.meshes.find((mesh) => mesh.type === "IfcWall")!;
    let minX = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < wall.positions.length; i += 3) {
      minX = Math.min(minX, wall.positions[i] + wall.origin[0]);
      maxZ = Math.max(maxZ, wall.positions[i + 2] + wall.origin[2]);
    }
    // The leader starts at the wall's start, 0.85 m off its face (1 m from its axis).
    const [x, , z] = geometry.annotations!.lines;
    expect(x).toBeCloseTo(minX, 3);
    expect(z - maxZ).toBeCloseTo(0.85, 3);
  });

  it("keeps only IfcAnnotation, skips unplaced primitives and frees every handle", () => {
    let freed = 0;
    const own = <T extends object>(item: T) => ({ ...item, free: () => void (freed += 1) });
    const collection: SymbolicCollectionLike = {
      polylineCount: 3,
      circleCount: 0,
      textCount: 2,
      getPolyline: (i) => own([
        { expressId: 1, ifcType: "IfcAnnotation", worldY: 2, points: new Float32Array([0, 0, 1, 0, 1, 1]), pointCount: 3, isClosed: true },
        { expressId: 2, ifcType: "IfcBeam", worldY: 0, points: new Float32Array([0, 0, 5, 0]), pointCount: 2, isClosed: false },
        { expressId: 3, ifcType: "IFCANNOTATION", worldY: Number.NaN, points: new Float32Array([0, 0, 5, 0]), pointCount: 2, isClosed: false },
      ][i]),
      getCircle: () => undefined,
      getText: (i) => own([
        { expressId: 1, ifcType: "IfcAnnotation", worldY: 2, content: "  ", x: 0, y: 0, height: 0, alignment: "", colorR: 0, colorG: 0, colorB: 0, colorA: 0 },
        { expressId: 4, ifcType: "IfcAnnotation", worldY: 2, content: "A\nB", x: 1, y: 2, height: 0, alignment: "", colorR: 1, colorG: 0, colorB: 0, colorA: 1 },
      ][i]),
    };
    const result = collectAnnotations(collection, [1, 1, 1]);
    // Three sides of the closed triangle, shifted by the render shift.
    expect(segments(result.lines)).toEqual([
      [-1, 1, -1, 0, 1, -1],
      [0, 1, -1, 0, 1, 0],
      [0, 1, 0, -1, 1, -1],
    ]);
    expect(result.texts).toEqual([
      { expressId: 4, content: "A\nB", position: [0, 1, 1], height: 0.18, alignment: "bottom-left", colour: [1, 0, 0, 1] },
    ]);
    expect(freed).toBe(5);
  });
});
