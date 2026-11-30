// @vitest-environment jsdom

import { describe, expect, it } from "vitest";

import { epsgFromSrsName, parseCityGml } from "@/lib/georef/citygml";
import { epsgFromReferenceSystem, parseCityJson } from "@/lib/georef/cityjson";

import {
  citySurfaces,
  cityTransform,
  crsUri,
  envelopeToCityGml,
  envelopeToCityJson,
  type CitySurface,
} from "../envelope-city";
import { gltfToMapMatrix, type EnvelopeElement, type EnvelopeGeoreference } from "../envelope-export";

/** Triangles given in IFC axes (Z-up), written in the render frame the exporter takes: (x, z, −y). */
function element(ifcClass: string, ...ifcTriangles: number[][]): EnvelopeElement {
  const positions: number[] = [];
  for (const t of ifcTriangles) for (let i = 0; i < 9; i += 3) positions.push(t[i], t[i + 2], -t[i + 1]);
  return { ifcClass, colour: [1, 1, 1, 1], positions: Float64Array.from(positions) };
}
/** A rectangle as two triangles, corners in order. */
function quad(a: number[], b: number[], c: number[], d: number[]): number[][] {
  return [[...a, ...b, ...c], [...a, ...c, ...d]];
}

// A 10 m × 10 m, 6 m building, seen as its envelope.
const wall = element(
  "IfcWall",
  ...quad([0, 0, 0], [10, 0, 0], [10, 0, 6], [0, 0, 6]), // outer face, y = 0
  ...quad([0, 0.3, 0], [0, 0.3, 6], [10, 0.3, 6], [10, 0.3, 0]), // inner face, y = 0.3
);
const roof = element(
  "IfcSlab",
  ...quad([0, 0, 6], [10, 0, 6], [10, 10, 6], [0, 10, 6]), // top
  ...quad([0, 0, 5.7], [0, 10, 5.7], [10, 10, 5.7], [10, 0, 5.7]), // underside, indoors-high
);
const ground = element("IfcSlab", ...quad([0, 0, 0], [0, 10, 0], [10, 10, 0], [10, 0, 0]), ...quad([0, 0, 0.3], [10, 0, 0.3], [10, 10, 0.3], [0, 10, 0.3]));
const ledge = element("IfcSlab", ...quad([2, 2, 3], [4, 2, 3], [4, 4, 3], [2, 4, 3]), ...quad([2, 2, 2.8], [2, 4, 2.8], [4, 4, 2.8], [4, 2, 2.8]));
const window_ = element("IfcWindow", ...quad([2, -0.05, 1], [3, -0.05, 1], [3, -0.05, 2], [2, -0.05, 2]));
const elements = [wall, roof, ground, ledge, window_];

const georeference: EnvelopeGeoreference = {
  crs: { name: "EPSG:3763", verticalDatum: "EPSG:5780" },
  eastings: -40000,
  northings: 165000,
  orthogonalHeight: 70,
  xAxisAbscissa: 1,
  xAxisOrdinate: 0,
  scale: 1,
};

const normal = (s: CitySurface, i = 0): number[] => {
  const t = s.triangles;
  const u = [t[i + 3] - t[i], t[i + 4] - t[i + 1], t[i + 5] - t[i + 2]];
  const v = [t[i + 6] - t[i], t[i + 7] - t[i + 1], t[i + 8] - t[i + 2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const l = Math.hypot(n[0], n[1], n[2]);
  return n.map((x) => x / l);
};

describe("citySurfaces", () => {
  const surfaces = citySurfaces(elements, [0, 0, 0], null);
  const find = (ifcClass: string, type: string) => surfaces.filter((s) => s.ifcClass === ifcClass && s.type === type);

  it("calls each face what it is", () => {
    expect(find("IfcWall", "WallSurface")).toHaveLength(1);
    expect(find("IfcSlab", "RoofSurface")).toHaveLength(1);
    expect(find("IfcSlab", "GroundSurface")).toHaveLength(1);
    // The roof's underside and the ledge's: both look down, both above the ground.
    expect(find("IfcSlab", "OuterCeilingSurface")).toHaveLength(2);
    // The ledge's top and the ground slab's: both look up, both with the roof above them.
    expect(find("IfcSlab", "OuterFloorSurface")).toHaveLength(2);
    expect(find("IfcWindow", "Window")).toHaveLength(1);
  });

  it("turns every face outward, whatever its winding was", () => {
    const [walls] = find("IfcWall", "WallSurface");
    // The outer face (y = 0) looks to −y, the inner one (y = 0.3) to +y: each away from the wall's middle.
    for (let i = 0; i < walls.triangles.length; i += 9) {
      const y = walls.triangles[i + 1];
      expect(Math.sign(normal(walls, i)[1])).toBe(y < 0.15 ? -1 : 1);
    }
    expect(normal(find("IfcSlab", "RoofSurface")[0])[2]).toBeCloseTo(1, 9);
    expect(normal(find("IfcSlab", "GroundSurface")[0])[2]).toBeCloseTo(-1, 9);
  });
});

describe("cityTransform", () => {
  it("puts a point where the GLB's map matrix does", () => {
    const g = { ...georeference, xAxisAbscissa: Math.cos(0.4), xAxisOrdinate: Math.sin(0.4), scale: 0.9998 };
    const shift: [number, number, number] = [5, 2, -3];
    const m = gltfToMapMatrix(shift, g);
    const p = [1.5, 2.5, -4];
    const expected = [0, 1, 2].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
    cityTransform(shift, g)(p[0], p[1], p[2]).forEach((v, k) => expect(v).toBeCloseTo(expected[k], 6));
  });
});

describe("crsUri", () => {
  it("is compound when the vertical datum is an EPSG code", () => {
    expect(crsUri(georeference, "url")).toBe(
      "https://www.opengis.net/def/crs-compound?1=https://www.opengis.net/def/crs/EPSG/0/3763&2=https://www.opengis.net/def/crs/EPSG/0/5780",
    );
    expect(crsUri(georeference, "urn")).toBe("urn:ogc:def:crs,crs:EPSG::3763,crs:EPSG::5780");
    expect(crsUri({ ...georeference, crs: { name: "EPSG:3763", verticalDatum: "Cascais" } }, "urn")).toBe("urn:ogc:def:crs:EPSG::3763");
    expect(crsUri(null, "url")).toBeNull();
  });
  it("reads back as the plan CRS in this app's readers", () => {
    expect(epsgFromReferenceSystem(crsUri(georeference, "url")!)).toBe(3763);
    expect(epsgFromSrsName(crsUri(georeference, "urn"))).toBe(3763);
    // And the plain forms as before.
    expect(epsgFromReferenceSystem("https://www.opengis.net/def/crs/EPSG/0/3763")).toBe(3763);
    expect(epsgFromSrsName("urn:ogc:def:crs:EPSG::3763")).toBe(3763);
  });
});

describe("envelopeToCityJson", () => {
  const text = envelopeToCityJson(elements, [0, 0, 0], { name: "test building", georeference });
  const data = JSON.parse(text);

  it("is CityJSON 2.0 with a transform and the CRS", () => {
    expect(data.type).toBe("CityJSON");
    expect(data.version).toBe("2.0");
    expect(data.transform.scale).toEqual([0.001, 0.001, 0.001]);
    expect(data.metadata.referenceSystem).toContain("EPSG/0/3763");
    for (const v of data.vertices) for (const c of v) expect(Number.isInteger(c)).toBe(true);
  });

  it("is one LoD3 building whose surfaces carry only their kind and IFC class", () => {
    const objects = Object.values(data.CityObjects) as Array<{ type: string; geometry: Array<Record<string, unknown>> }>;
    expect(objects).toHaveLength(1);
    expect(objects[0].type).toBe("Building");
    const [geometry] = objects[0].geometry as Array<{
      type: string;
      lod: string;
      boundaries: unknown[];
      semantics: { surfaces: Array<Record<string, string>>; values: number[] };
    }>;
    expect(geometry.type).toBe("MultiSurface");
    expect(geometry.lod).toBe("3");
    expect(geometry.semantics.values).toHaveLength(geometry.boundaries.length);
    for (const s of geometry.semantics.surfaces) expect(Object.keys(s).sort()).toEqual(["ifcClass", "type"]);
    expect(geometry.semantics.surfaces.map((s) => s.type)).toContain("Window");
  });

  it("is in map coordinates", () => {
    const [minX, minY, minZ] = data.metadata.geographicalExtent;
    // IFC (0, −0.05, 0) → E −40000, N 165000 − 0.05, H 70.
    expect(minX).toBeCloseTo(-40000, 6);
    expect(minY).toBeCloseTo(164999.95, 6);
    expect(minZ).toBeCloseTo(70, 6);
  });

  it("reads back in this app's CityJSON reader", () => {
    const read = parseCityJson(text);
    expect(read.epsg).toBe(3763);
    expect(read.objectCount).toBe(1);
    expect(read.positions.length).toBeGreaterThan(0);
  });
});

describe("envelopeToCityGml", () => {
  const text = envelopeToCityGml(elements, [0, 0, 0], { name: "test <building>", georeference });
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const local = (name: string) => [...doc.getElementsByTagName("*")].filter((e) => e.localName === name);

  it("is well-formed CityGML 2.0", () => {
    expect(doc.querySelector("parsererror")).toBeNull();
    expect(doc.documentElement.namespaceURI).toBe("http://www.opengis.net/citygml/2.0");
    expect(local("Building")).toHaveLength(1);
    expect(local("Envelope")[0].getAttribute("srsName")).toBe("urn:ogc:def:crs,crs:EPSG::3763,crs:EPSG::5780");
  });

  it("puts the window in the wall as an opening", () => {
    const [win] = local("Window");
    expect(win.parentElement!.localName).toBe("opening");
    expect(win.parentElement!.parentElement!.localName).toBe("WallSurface");
  });

  it("gives every surface its IFC class and nothing else", () => {
    for (const name of ["WallSurface", "RoofSurface", "GroundSurface", "OuterCeilingSurface", "OuterFloorSurface", "Window"]) {
      const [surface] = local(name);
      const attributes = [...surface.children].filter((c) => c.localName === "stringAttribute");
      expect(attributes.map((a) => a.getAttribute("name"))).toEqual(["ifcClass"]);
    }
  });

  it("closes every ring", () => {
    for (const list of local("posList")) {
      const v = list.textContent!.trim().split(/\s+/).map(Number);
      expect(v.slice(0, 3)).toEqual(v.slice(-3));
      expect(v).toHaveLength(12);
    }
  });

  it("reads back in this app's CityGML reader", () => {
    const read = parseCityGml(text);
    expect(read.positions.length).toBeGreaterThan(0);
    expect(read.origin.easting).toBeGreaterThan(-40100);
    expect(read.origin.easting).toBeLessThan(-39900);
  });
});
