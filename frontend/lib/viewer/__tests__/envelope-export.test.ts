import { describe, expect, it } from "vitest";

import { localToMap } from "@/lib/georef/transform";

import {
  compoundAngle,
  envelopeToIfc,
  gltfToIfcMatrix,
  gltfToMapMatrix,
  ifcEntityFor,
  type EnvelopeGeoreference,
  indexTriangles,
  newGlobalId,
  stepReal,
  stepString,
} from "../envelope-export";

describe("newGlobalId", () => {
  it("is 22 characters of IFC's base 64, the first 0–3", () => {
    for (let i = 0; i < 50; i++) {
      const id = newGlobalId();
      expect(id).toMatch(/^[0-3][0-9A-Za-z_$]{21}$/);
    }
  });
  it("encodes the UUID as IfcOpenShell's guid.compress does", () => {
    // 00000000-0000-4000-8000-000000000000 → version and variant bits only.
    // 00000000-0000-4000-8000-000000000000: "00", then 3-byte groups 0, 0x40, 0x8000, 0, 0.
    expect(newGlobalId(new Uint8Array(16))).toBe("0000000010080000000000");
  });
});

describe("ifcEntityFor", () => {
  it("knows IFC 4.3's own classes", () => {
    expect(ifcEntityFor("IfcCourse")).toEqual({ entity: "IfcCourse", attributes: 9 });
    expect(ifcEntityFor("IfcOpeningElement").entity).toBe("IfcBuildingElementProxy");
  });
  it("keeps a known class, with its attribute count", () => {
    expect(ifcEntityFor("IfcWall")).toEqual({ entity: "IfcWall", attributes: 9 });
    expect(ifcEntityFor("IFCWINDOW")).toEqual({ entity: "IfcWindow", attributes: 13 });
  });
  it("writes a standard case as its parent", () => {
    expect(ifcEntityFor("IfcWallStandardCase").entity).toBe("IfcWall");
    expect(ifcEntityFor("IfcSlabElementedCase").entity).toBe("IfcSlab");
  });
  it("makes anything else a proxy naming its class", () => {
    expect(ifcEntityFor("IfcSpace")).toEqual({ entity: "IfcBuildingElementProxy", attributes: 9, objectType: "IfcSpace" });
    expect(ifcEntityFor("").objectType).toBe("Unknown");
  });
});

describe("STEP values", () => {
  it("writes reals with a decimal point and no negative zero", () => {
    expect(stepReal(3)).toBe("3.");
    expect(stepReal(-0)).toBe("0.");
    expect(stepReal(1.23456789)).toBe("1.234568");
    expect(stepReal(-123456.5)).toBe("-123456.5");
  });
  it("escapes strings", () => {
    expect(stepString("O'Neil\\x")).toBe("'O''Neil\\\\x'");
    expect(stepString("Ação")).toBe("'A\\X2\\00E700E3\\X0\\o'");
  });
});

describe("indexTriangles", () => {
  it("shares corners and drops collapsed triangles", () => {
    const quad = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0];
    const { points, indices } = indexTriangles(quad);
    expect(points).toHaveLength(12);
    expect(indices).toEqual([0, 1, 2, 0, 2, 3]);
  });
});

describe("envelopeToIfc", () => {
  let n = 0;
  const ifc = envelopeToIfc(
    [
      { ifcClass: "IfcWall", colour: [1, 1, 1, 1], positions: Float64Array.from([0, 0, 0, 1, 0, 0, 0, 2, -3]) },
      { ifcClass: "IfcSpace", colour: [1, 1, 1, 1], positions: Float64Array.from([0, 0, 0, 1, 0, 0, 1, 1, 0]) },
    ],
    [100, 10, -50],
    { fileName: "x.ifc", projectName: "x", timestamp: new Date("2026-01-01T00:00:00Z"), globalId: () => `g${n++}` },
  );

  it("is an IFC 4.3 file", () => {
    expect(ifc.startsWith("ISO-10303-21;")).toBe(true);
    expect(ifc).toContain("FILE_SCHEMA(('IFC4X3_ADD2'));");
    expect(ifc.trimEnd().endsWith("END-ISO-10303-21;")).toBe(true);
  });

  it("writes each element as its class, with nothing but GlobalId, placement and shape", () => {
    expect(ifc).toMatch(/=IFCWALL\('g\d+',\$,\$,\$,\$,#\d+,#\d+,\$,\$\);/);
    expect(ifc).toMatch(/=IFCBUILDINGELEMENTPROXY\('g\d+',\$,\$,\$,'IfcSpace',#\d+,#\d+,\$,\$\);/);
    expect(ifc).toMatch(/IFCRELCONTAINEDINSPATIALSTRUCTURE\('g\d+',\$,\$,\$,\(#\d+,#\d+\),#\d+\)/);
  });

  it("adds the shift back and turns Y-up into Z-up", () => {
    // Render (0, 2, −3) + (100, 10, −50) = (100, 12, −53) → IFC (100, 53, 12).
    expect(ifc).toContain("IFCCARTESIANPOINTLIST3D(((100.,50.,10.),(101.,50.,10.),(100.,53.,12.)),$)");
    expect(ifc).toMatch(/IFCTRIANGULATEDFACESET\(#\d+,\$,\.F\.,\(\(1,2,3\)\),\$\)/);
  });

  it("references only entities it defines", () => {
    const defined = new Set([...ifc.matchAll(/^#(\d+)=/gm)].map((m) => m[1]));
    for (const m of ifc.matchAll(/#(\d+)(?!=)/g)) expect(defined.has(m[1])).toBe(true);
  });
});

describe("georeferencing", () => {
  const g: EnvelopeGeoreference = {
    crs: { name: "EPSG:3763", verticalDatum: "Cascais" },
    eastings: -40000,
    northings: 165000,
    orthogonalHeight: 80,
    xAxisAbscissa: Math.cos(0.3),
    xAxisOrdinate: Math.sin(0.3),
    scale: 0.9999,
    site: { latitude: 41.1234567, longitude: -8.6123456, elevation: 80 },
    trueNorth: [-0.021, 0.9998],
  };
  const shift: [number, number, number] = [12, 3, -7];
  const apply = (m: number[], [x, y, z]: number[]) => [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];

  it("takes a glTF point to the IFC file's coordinates", () => {
    // Render (1, 2, 3) + (12, 3, −7) = (13, 5, −4) → IFC (13, 4, 5).
    expect(apply(gltfToIfcMatrix(shift), [1, 2, 3])).toEqual([13, 4, 5]);
  });

  it("takes a glTF point where IfcMapConversion takes its IFC point", () => {
    const point = [1, 2, 3];
    const [x, y, z] = apply(gltfToIfcMatrix(shift), point);
    const map = localToMap(
      { x, y, z },
      { conversion: { ...g, scale: g.scale }, epsg: 3763, lengthUnitScale: 1 },
    );
    const [e, n, h] = apply(gltfToMapMatrix(shift, g), point);
    expect(e).toBeCloseTo(map.easting, 6);
    expect(n).toBeCloseTo(map.northing, 6);
    expect(h).toBeCloseTo(map.height!, 6);
  });

  it("writes latitude and longitude as compound angles", () => {
    expect(compoundAngle(41.5)).toBe("(41,30,0,0)");
    expect(compoundAngle(-8.6123456)).toBe("(-8,-36,-44,-444160)");
  });

  it("writes the CRS and the map conversion from the model context", () => {
    const ifc = envelopeToIfc(
      [{ ifcClass: "IfcWall", colour: [1, 1, 1, 1], positions: Float64Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0]) }],
      [0, 0, 0],
      { fileName: "g.ifc", projectName: "g", georeference: g },
    );
    const context = /#(\d+)=IFCGEOMETRICREPRESENTATIONCONTEXT\(/.exec(ifc)![1];
    const metre = /#(\d+)=IFCSIUNIT\(\*,\.LENGTHUNIT\.,\$,\.METRE\.\)/.exec(ifc)![1];
    const crs = new RegExp(`#(\\d+)=IFCPROJECTEDCRS\\('EPSG:3763',\\$,\\$,'Cascais',\\$,\\$,#${metre}\\)`).exec(ifc);
    expect(crs).not.toBeNull();
    expect(ifc).toContain(
      `IFCMAPCONVERSION(#${context},#${crs![1]},-40000.,165000.,80.,${Number(Math.cos(0.3).toFixed(12))},${Number(Math.sin(0.3).toFixed(12))},0.9999)`,
    );
    const north = /#(\d+)=IFCDIRECTION\(\(-0\.021,0\.9998\)\)/.exec(ifc);
    expect(north).not.toBeNull();
    expect(ifc).toContain(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#4,#${north![1]})`);
    expect(ifc).toMatch(/IFCSITE\('[^']+',\$,'Site',\$,\$,#\d+,\$,\$,\.ELEMENT\.,\(41,7,24,444120\),\(-8,-36,-44,-444160\),80\.,\$,\$\)/);
  });

  it("writes none of it for a model with none", () => {
    const ifc = envelopeToIfc([], [0, 0, 0], { fileName: "n.ifc", projectName: "n", georeference: null });
    expect(ifc).not.toContain("IFCMAPCONVERSION");
    expect(ifc).not.toContain("IFCPROJECTEDCRS");
  });
});
