/**
 * The envelope as a city model: CityJSON 2.0 and CityGML 2.0, LoD3.
 *
 * One `Building`, whose envelope is surfaces, each element's faces grouped by
 * what they are in CityGML's terms. Nothing about an element is written but
 * its IFC class (`ifcClass`, on each surface).
 *
 * **What a face is.** IFC carries no "outside": the class and the face's
 * direction have to say it, and the triangles' winding cannot be trusted. So
 * each face is first turned to point away from its element's centre (a wall's
 * outer face away from the wall's middle, a slab's top up), then:
 *
 * - an `IfcWindow` or `IfcDoor` is a `Window` or `Door`;
 * - a face looking up is a `RoofSurface`, or an `OuterFloorSurface` when more
 *   of the envelope lies above it (a ledge, a balcony floor);
 * - a face looking down is a `GroundSurface` at the bottom of the building, an
 *   `OuterCeilingSurface` above it (the underside of an overhang);
 * - anything else is a `WallSurface`.
 *
 * **Where.** In the CRS when the model is georeferenced (`IfcMapConversion`
 * applied: easting, northing, height), declared as a compound CRS when the
 * vertical datum is an EPSG code; otherwise in the IFC file's own coordinates,
 * with no CRS — a reader then has nothing to place it by, and is told so by
 * the absence.
 *
 * Faces are the envelope's triangles: valid surfaces everywhere, if more of
 * them than a hand-made model would have.
 */

import type { Vec3 } from "@/lib/ifc/types";

import type { EnvelopeElement, EnvelopeGeoreference } from "./envelope-export";

export type CitySurfaceType =
  | "WallSurface"
  | "RoofSurface"
  | "GroundSurface"
  | "OuterCeilingSurface"
  | "OuterFloorSurface"
  | "Window"
  | "Door";

/** One element's faces of one kind, in output coordinates (Z-up), three corners each, outward. */
export type CitySurface = {
  type: CitySurfaceType;
  ifcClass: string;
  triangles: number[];
};

/** A face looking more than this far up (or down) is horizontal-ish: cos 72.5°. */
const UP = 0.3;
/** Within this of the lowest point, a downward face is on the ground, in metres. */
const GROUND_BAND = 0.5;
/** Something this much higher over a face covers it, in metres. */
const COVER = 0.2;
/** Plan cells for "is anything above", in metres. */
const CELL = 0.5;

/** Render frame (Y-up, RTC-shifted) → IFC metres → the CRS when georeferenced. */
export function cityTransform(originShift: Vec3, g: EnvelopeGeoreference | null | undefined) {
  const length = g ? Math.hypot(g.xAxisAbscissa, g.xAxisOrdinate) || 1 : 1;
  const cos = g ? g.xAxisAbscissa / length : 1, sin = g ? g.xAxisOrdinate / length : 0, k = g?.scale ?? 1;
  return (x: number, y: number, z: number): Vec3 => {
    const X = x + originShift[0], Y = -(z + originShift[2]), Z = y + originShift[1];
    if (!g) return [X, Y, Z];
    return [
      g.eastings + k * (X * cos - Y * sin),
      g.northings + k * (X * sin + Y * cos),
      g.orthogonalHeight + k * Z,
    ];
  };
}

/** The envelope's faces, oriented and classified (see the file's comment). */
export function citySurfaces(
  elements: EnvelopeElement[],
  originShift: Vec3,
  georeference: EnvelopeGeoreference | null | undefined,
): CitySurface[] {
  const toOutput = cityTransform(originShift, georeference);
  type Face = { p: number[]; n: Vec3; c: Vec3; element: number };
  const faces: Face[] = [];
  let minZ = Infinity;

  elements.forEach((element, e) => {
    const pts: number[] = [];
    for (let i = 0; i < element.positions.length; i += 3) {
      pts.push(...toOutput(element.positions[i], element.positions[i + 1], element.positions[i + 2]));
    }
    // The element's middle, to tell its outside from its inside.
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pts.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], pts[i + k]);
        hi[k] = Math.max(hi[k], pts[i + k]);
      }
    }
    const middle = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2);
    minZ = Math.min(minZ, lo[2]);

    for (let i = 0; i + 8 < pts.length; i += 9) {
      const a = pts.slice(i, i + 3), b = pts.slice(i + 3, i + 6), c = pts.slice(i + 6, i + 9);
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      let n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const length = Math.hypot(...n);
      if (length < 1e-12) continue;
      n = [n[0] / length, n[1] / length, n[2] / length];
      const centroid: Vec3 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
      const away = (centroid[0] - middle[0]) * n[0] + (centroid[1] - middle[1]) * n[1] + (centroid[2] - middle[2]) * n[2];
      // Turned outward: winding b ↔ c, normal flipped.
      const p = away < 0 ? [...a, ...c, ...b] : [...a, ...b, ...c];
      if (away < 0) n = [-n[0], -n[1], -n[2]];
      faces.push({ p, n, c: centroid, element: e });
    }
  });

  // The highest face over each plan cell, for "is anything above this".
  const top = new Map<string, number>();
  const cellKey = (x: number, y: number) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
  for (const f of faces) {
    if (Math.abs(f.n[2]) < UP) continue;
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = f.p;
    const x0 = Math.floor(Math.min(ax, bx, cx) / CELL), x1 = Math.floor(Math.max(ax, bx, cx) / CELL);
    const y0 = Math.floor(Math.min(ay, by, cy) / CELL), y1 = Math.floor(Math.max(ay, by, cy) / CELL);
    const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(det) < 1e-12) continue;
    for (let gx = x0; gx <= x1; gx++) for (let gy = y0; gy <= y1; gy++) {
      // The plane's height at the cell's middle, if the middle is on the face.
      const px = (gx + 0.5) * CELL, py = (gy + 0.5) * CELL;
      const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / det;
      const l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / det;
      const l3 = 1 - l1 - l2;
      if (l1 < 0 || l2 < 0 || l3 < 0) continue;
      const z = l1 * az + l2 * bz + l3 * cz;
      const key = `${gx},${gy}`;
      if (z > (top.get(key) ?? -Infinity)) top.set(key, z);
    }
  }

  const groups = new Map<string, CitySurface>();
  for (const f of faces) {
    const ifcClass = elements[f.element].ifcClass || "Unknown";
    const upper = ifcClass.toUpperCase();
    let type: CitySurfaceType;
    if (upper === "IFCWINDOW") type = "Window";
    else if (upper === "IFCDOOR") type = "Door";
    else if (f.n[2] >= UP) {
      const above = top.get(cellKey(f.c[0], f.c[1])) ?? -Infinity;
      type = above > f.c[2] + COVER ? "OuterFloorSurface" : "RoofSurface";
    } else if (f.n[2] <= -UP) {
      type = f.c[2] <= minZ + GROUND_BAND ? "GroundSurface" : "OuterCeilingSurface";
    } else type = "WallSurface";
    const key = `${f.element}|${type}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { type, ifcClass, triangles: [] }));
    group.triangles.push(...f.p);
  }
  return [...groups.values()];
}

/** The CRS as an OGC URI, compound when the vertical datum is an EPSG code too. */
export function crsUri(g: EnvelopeGeoreference | null | undefined, style: "url" | "urn"): string | null {
  const horizontal = epsgCode(g?.crs.name);
  if (horizontal === null) return null;
  const vertical = epsgCode(g?.crs.verticalDatum);
  if (style === "url") {
    const one = (code: number) => `https://www.opengis.net/def/crs/EPSG/0/${code}`;
    return vertical === null
      ? one(horizontal)
      : `https://www.opengis.net/def/crs-compound?1=${one(horizontal)}&2=${one(vertical)}`;
  }
  return vertical === null
    ? `urn:ogc:def:crs:EPSG::${horizontal}`
    : `urn:ogc:def:crs,crs:EPSG::${horizontal},crs:EPSG::${vertical}`;
}

function epsgCode(text: string | undefined): number | null {
  const match = /EPSG\D{0,3}(\d{4,6})/i.exec(text ?? "");
  return match ? Number(match[1]) : null;
}

function bounds(surfaces: CitySurface[]): [number, number, number, number, number, number] {
  const b: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const s of surfaces) {
    for (let i = 0; i < s.triangles.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        b[k] = Math.min(b[k], s.triangles[i + k]);
        b[k + 3] = Math.max(b[k + 3], s.triangles[i + k]);
      }
    }
  }
  return b;
}

/** CityJSON 2.0: one Building, one LoD3 MultiSurface, semantics per element and kind. */
export function envelopeToCityJson(
  elements: EnvelopeElement[],
  originShift: Vec3,
  options: { name: string; georeference?: EnvelopeGeoreference | null },
): string {
  const surfaces = citySurfaces(elements, originShift, options.georeference);
  const [minX, minY, minZ, maxX, maxY, maxZ] = bounds(surfaces);
  const scale = 0.001;
  const translate = surfaces.length > 0 ? [minX, minY, minZ] : [0, 0, 0];
  const vertices: number[][] = [];
  const index = new Map<string, number>();
  const vertex = (x: number, y: number, z: number) => {
    const q = [
      Math.round((x - translate[0]) / scale),
      Math.round((y - translate[1]) / scale),
      Math.round((z - translate[2]) / scale),
    ];
    const key = q.join(",");
    let n = index.get(key);
    if (n === undefined) {
      n = vertices.length;
      index.set(key, n);
      vertices.push(q);
    }
    return n;
  };

  const boundaries: number[][][] = [];
  const values: number[] = [];
  surfaces.forEach((surface, s) => {
    for (let i = 0; i < surface.triangles.length; i += 9) {
      const t = surface.triangles;
      const a = vertex(t[i], t[i + 1], t[i + 2]), b = vertex(t[i + 3], t[i + 4], t[i + 5]), c = vertex(t[i + 6], t[i + 7], t[i + 8]);
      // Collapsed at a millimetre: not a surface.
      if (a === b || b === c || c === a) continue;
      boundaries.push([[a, b, c]]);
      values.push(s);
    }
  });

  const id = options.name.replace(/[^A-Za-z0-9_.-]/g, "_") || "envelope";
  const referenceSystem = crsUri(options.georeference, "url");
  const document = {
    type: "CityJSON",
    version: "2.0",
    transform: { scale: [scale, scale, scale], translate },
    metadata: {
      title: options.name,
      ...(referenceSystem ? { referenceSystem } : {}),
      ...(surfaces.length > 0 ? { geographicalExtent: [minX, minY, minZ, maxX, maxY, maxZ] } : {}),
    },
    CityObjects: {
      [id]: {
        type: "Building",
        geometry: [
          {
            type: "MultiSurface",
            lod: "3",
            boundaries,
            semantics: {
              surfaces: surfaces.map((s) => ({ type: s.type, ifcClass: s.ifcClass })),
              values,
            },
          },
        ],
      },
    },
    vertices,
  };
  return JSON.stringify(document);
}

/** To a tenth of a millimetre; never `-0`. */
const real = (value: number) => String(Number(value.toFixed(4)) || 0);

const xmlText = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * CityGML 2.0: one `bldg:Building`, a thematic surface per element and kind
 * under `bldg:boundedBy`, windows and doors as `bldg:opening` of the surface
 * nearest them (CityGML has an opening belong to a wall, roof or the like).
 */
export function envelopeToCityGml(
  elements: EnvelopeElement[],
  originShift: Vec3,
  options: { name: string; georeference?: EnvelopeGeoreference | null },
): string {
  const surfaces = citySurfaces(elements, originShift, options.georeference);
  const srsName = crsUri(options.georeference, "urn");
  const [minX, minY, minZ, maxX, maxY, maxZ] = bounds(surfaces);
  let ids = 0;
  const gmlId = (prefix: string) => `${prefix}_${(ids++).toString(36)}`;

  const multiSurface = (triangles: number[], indent: string) => {
    const members: string[] = [];
    for (let i = 0; i < triangles.length; i += 9) {
      const t = triangles;
      const ring = [t[i], t[i + 1], t[i + 2], t[i + 3], t[i + 4], t[i + 5], t[i + 6], t[i + 7], t[i + 8], t[i], t[i + 1], t[i + 2]]
        .map(real)
        .join(" ");
      members.push(
        `${indent}  <gml:surfaceMember><gml:Polygon><gml:exterior><gml:LinearRing><gml:posList srsDimension="3">${ring}</gml:posList></gml:LinearRing></gml:exterior></gml:Polygon></gml:surfaceMember>`,
      );
    }
    return `${indent}<bldg:lod3MultiSurface>\n${indent} <gml:MultiSurface>\n${members.join("\n")}\n${indent} </gml:MultiSurface>\n${indent}</bldg:lod3MultiSurface>`;
  };
  const classAttribute = (ifcClass: string, indent: string) =>
    `${indent}<gen:stringAttribute name="ifcClass"><gen:value>${xmlText(ifcClass)}</gen:value></gen:stringAttribute>`;

  const boundaries = surfaces.filter((s) => s.type !== "Window" && s.type !== "Door");
  const openings = surfaces.filter((s) => s.type === "Window" || s.type === "Door");
  // Each opening to the boundary surface nearest its middle.
  const boxes = boundaries.map((s) => bounds([s]));
  const hosted = boundaries.map(() => [] as CitySurface[]);
  const orphans: CitySurface[] = [];
  for (const opening of openings) {
    const [x0, y0, z0, x1, y1, z1] = bounds([opening]);
    const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
    let best = -1, bestDistance = Infinity;
    boxes.forEach((b, i) => {
      const d = Math.hypot(
        Math.max(b[0] - c[0], 0, c[0] - b[3]),
        Math.max(b[1] - c[1], 0, c[1] - b[4]),
        Math.max(b[2] - c[2], 0, c[2] - b[5]),
      );
      if (d < bestDistance) {
        bestDistance = d;
        best = i;
      }
    });
    if (best >= 0) hosted[best].push(opening);
    else orphans.push(opening);
  }

  const parts: string[] = [];
  const emit = (surface: CitySurface, own: CitySurface[]) => {
    // Openings with nothing to sit in are walls: a window is in a wall.
    const type = surface.type === "Window" || surface.type === "Door" ? "WallSurface" : surface.type;
    const lines = [
      `   <bldg:boundedBy>`,
      `    <bldg:${type} gml:id="${gmlId(type)}">`,
      classAttribute(surface.ifcClass, "     "),
      multiSurface(surface.triangles, "     "),
    ];
    for (const opening of own) {
      lines.push(
        `     <bldg:opening>`,
        `      <bldg:${opening.type} gml:id="${gmlId(opening.type)}">`,
        classAttribute(opening.ifcClass, "       "),
        multiSurface(opening.triangles, "       "),
        `      </bldg:${opening.type}>`,
        `     </bldg:opening>`,
      );
    }
    lines.push(`    </bldg:${type}>`, `   </bldg:boundedBy>`);
    parts.push(lines.join("\n"));
  };
  boundaries.forEach((s, i) => emit(s, hosted[i]));
  orphans.forEach((s) => emit(s, []));

  const srs = srsName ? ` srsName="${srsName}"` : "";
  const envelope =
    surfaces.length > 0
      ? `  <gml:boundedBy>\n   <gml:Envelope${srs} srsDimension="3">\n    <gml:lowerCorner>${[minX, minY, minZ].map(real).join(" ")}</gml:lowerCorner>\n    <gml:upperCorner>${[maxX, maxY, maxZ].map(real).join(" ")}</gml:upperCorner>\n   </gml:Envelope>\n  </gml:boundedBy>\n`
      : "";
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0" xmlns:bldg="http://www.opengis.net/citygml/building/2.0" xmlns:gen="http://www.opengis.net/citygml/generics/2.0" xmlns:gml="http://www.opengis.net/gml" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.opengis.net/citygml/building/2.0 http://schemas.opengis.net/citygml/building/2.0/building.xsd http://www.opengis.net/citygml/generics/2.0 http://schemas.opengis.net/citygml/generics/2.0/generics.xsd">`,
    ` <gml:name>${xmlText(options.name)}</gml:name>`,
    envelope.replace(/^ {2}/gm, " ").trimEnd(),
    ` <core:cityObjectMember>`,
    `  <bldg:Building gml:id="${gmlId("Building")}">`,
    ...parts,
    `  </bldg:Building>`,
    ` </core:cityObjectMember>`,
    `</core:CityModel>`,
  ]
    .filter((line) => line !== "")
    .join("\n") + "\n";
}
