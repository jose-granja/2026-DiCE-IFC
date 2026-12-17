import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { collectGrids, gridOwners, type StepReader } from "../grids";
import { ifcLiteAdapter } from "../ifc-lite-adapter";

const FIXTURE = path.resolve(__dirname, "../../../fixtures/ifc/grids-ifc4.ifc");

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

const round = (v: number) => Math.round(v * 1000) / 1000 + 0;

/** Segments of `owner`, as rounded render-space point pairs. */
function segmentsOf(lines: Float32Array, owners: Uint32Array, owner: number): number[][] {
  const out: number[][] = [];
  for (let v = 0; v < owners.length; v += 2) {
    if (owners[v] === owner) out.push(Array.from(lines.subarray(v * 3, v * 3 + 6), round));
  }
  return out;
}

describe("IfcGrid axes and tags", () => {
  it("reads polyline, indexed and trimmed-line axes where the engine puts them", async () => {
    const geometry = await geometryOf(new Uint8Array(await readFile(FIXTURE)), "grids-ifc4.ifc");
    const grids = geometry.grids!;

    // The engine's own symbolic pass returns these polyline axes at exactly
    // these points (IFC (20, 8)…(20, 18) on Level 1 is render (20, 3, −8)…).
    expect(segmentsOf(grids.lines, grids.lineOwners, 223)).toEqual([
      [20, 3, -8, 20, 3, -18],
      [26, 3, -8, 26, 3, -18],
      [18, 3, -10, 28, 3, -10],
      [18, 3, -15, 28, 3, -15],
    ]);
    // The same grid on Level 2, as Revit writes it — which the engine skips.
    expect(segmentsOf(grids.lines, grids.lineOwners, 323)).toEqual([
      [20, 6, -8, 20, 6, -13],
      [20, 6, -13, 20, 6, -18],
      [26, 6, -8, 26, 6, -18],
      [32, 6, -8, 32, 6, -18],
      [18, 6, -10, 28, 6, -10],
      [18, 6, -15, 28, 6, -15],
    ]);
    // Turned 90°: as the engine draws it too.
    expect(segmentsOf(grids.lines, grids.lineOwners, 423)).toEqual([
      [0, 3, -30, 0, 3, -34],
      [1, 3, -30, -1, 3, -30],
    ]);
    expect(gridOwners(grids)).toEqual(new Set([223, 323, 423]));
    // A grid has no surface.
    expect(geometry.meshes.some((mesh) => mesh.type === "IfcGrid")).toBe(false);

    // Two bubbles per axis; the Level 2 copies of A, B, 1 and 2 sit over
    // Level 1's in plan and are dropped.
    const tags = grids.tags.map((tag) => ({
      ...tag,
      end: tag.end.map(round),
      direction: tag.direction.map(round),
    }));
    expect(tags.map((tag) => tag.label).sort()).toEqual(
      ["1", "1", "2", "2", "A", "A", "B", "B", "C", "C", "R", "R", "S", "S"],
    );
    expect(tags).toContainEqual({ expressId: 223, label: "A", end: [20, 3, -8], direction: [0, 0, 1] });
    expect(tags).toContainEqual({ expressId: 223, label: "A", end: [20, 3, -18], direction: [0, 0, -1] });
    expect(tags).toContainEqual({ expressId: 323, label: "C", end: [32, 6, -18], direction: [0, 0, -1] });
    expect(tags).toContainEqual({ expressId: 423, label: "S", end: [-1, 3, -30], direction: [-1, 0, 0] });
  });

  it("stays on the model when the engine re-bases large coordinates", async () => {
    // The same file with the site 500 km east and 4 600 km north.
    const text = (await readFile(FIXTURE, "utf8"))
      .replace("#40= IFCAXIS2PLACEMENT3D(#10,$,$);\n#41= IFCLOCALPLACEMENT($,#40);",
        "#40= IFCAXIS2PLACEMENT3D(#10,$,$);\n#9= IFCCARTESIANPOINT((500000.,4600000.,100.));\n#39= IFCAXIS2PLACEMENT3D(#9,$,$);\n#41= IFCLOCALPLACEMENT($,#39);");
    expect(text).toContain("#39=");
    const geometry = await geometryOf(new TextEncoder().encode(text), "grids-far.ifc");
    expect(geometry.coordinates.hasLargeCoordinates).toBe(true);

    const wall = geometry.meshes.find((mesh) => mesh.type === "IfcWall")!;
    let minX = Infinity;
    let maxZ = -Infinity;
    let minY = Infinity;
    for (let i = 0; i < wall.positions.length; i += 3) {
      minX = Math.min(minX, wall.positions[i] + wall.origin[0]);
      minY = Math.min(minY, wall.positions[i + 1] + wall.origin[1]);
      maxZ = Math.max(maxZ, wall.positions[i + 2] + wall.origin[2]);
    }
    // Axis A is 10 m east of the wall's start (IFC x 20 against 10), its
    // start 11.85 m south of the wall's north face, at the wall's foot.
    const [x, y, z] = geometry.grids!.lines;
    expect(x - minX).toBeCloseTo(10, 3);
    expect(y).toBeCloseTo(minY, 3);
    expect(z - maxZ).toBeCloseTo(11.85, 3);
  });

  it("reads millimetres, arc segments and nested placements", () => {
    // Entities by id, attributes by name: what the adapter's reader hands over.
    const entities: Record<number, { type: string; attrs: Record<string, unknown> }> = {
      1: { type: "IFCGRID", attrs: { ObjectPlacement: 2, UAxes: [10], VAxes: [20], WAxes: undefined } },
      2: { type: "IFCLOCALPLACEMENT", attrs: { PlacementRelTo: 3, RelativePlacement: 4 } },
      3: { type: "IFCLOCALPLACEMENT", attrs: { PlacementRelTo: null, RelativePlacement: 5 } },
      4: { type: "IFCAXIS2PLACEMENT3D", attrs: { Location: 6 } },
      5: { type: "IFCAXIS2PLACEMENT3D", attrs: { Location: 7 } },
      6: { type: "IFCCARTESIANPOINT", attrs: { Coordinates: [1000, 0, 0] } },
      7: { type: "IFCCARTESIANPOINT", attrs: { Coordinates: [0, 0, 2000] } },
      10: { type: "IFCGRIDAXIS", attrs: { AxisTag: "A", AxisCurve: 11 } },
      // Typed values as the parser gives them: `[type, value]`.
      11: { type: "IFCINDEXEDPOLYCURVE", attrs: { Points: 12, Segments: [["IFCARCINDEX", [1, 2, 3]]] } },
      // A half circle of radius 1 m round the origin, in millimetres.
      12: { type: "IFCCARTESIANPOINTLIST2D", attrs: { CoordList: [[1000, 0], [0, 1000], [-1000, 0]] } },
      20: { type: "IFCGRIDAXIS", attrs: { AxisTag: "1", AxisCurve: 21 } },
      21: { type: "IFCCIRCLE", attrs: {} },
    };
    const reader: StepReader = {
      entity(reference) {
        const id = typeof reference === "string" ? Number(reference.slice(1)) : reference;
        const entity = typeof id === "number" ? entities[id] : undefined;
        return entity ? { type: entity.type, attr: (name) => entity.attrs[name] } : null;
      },
      idsOf: (type) => (type === "IFCGRID" ? [1] : []),
    };
    const grids = collectGrids(reader, { unitScale: 0.001, toRender: ([x, y, z]) => [x, z, -y] });

    // The circle axis is not read; the arc is, round (1, 0) at 2 m up.
    const points: number[][] = [];
    for (let i = 0; i < grids.lines.length; i += 3) points.push(Array.from(grids.lines.subarray(i, i + 3)));
    expect(points.length).toBeGreaterThanOrEqual(16);
    for (const [x, y, z] of points) {
      expect(y).toBeCloseTo(2, 6);
      expect(Math.hypot(x - 1, z)).toBeCloseTo(1, 5);
    }
    expect(points[0].map(round)).toEqual([2, 2, 0]);
    expect(points.at(-1)!.map(round)).toEqual([0, 2, 0]);
    // Through (0, 1): render z −1.
    expect(points.some(([x, , z]) => Math.abs(x - 1) < 1e-6 && Math.abs(z + 1) < 1e-6)).toBe(true);
    expect(grids.tags.map((tag) => tag.label)).toEqual(["A", "A"]);
  });
});
