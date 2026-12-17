import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { gradeGeoreferencing, missingGeoreferencing } from "@/lib/georef/logeoref";
import { ifcLiteAdapter, resetIfcLiteAdapter } from "../ifc-lite-adapter";

/**
 * A file with an `IfcSite` latitude/longitude and no `IfcMapConversion` or
 * `IfcProjectedCRS` — what Revit writes by default. The engine invents both
 * from the site (longitude as eastings, EPSG:4326), and passing them on graded
 * such a file LoGeoRef 50, "fully georeferenced".
 */

let wall = "";

beforeAll(async () => {
  wall = await readFile(
    path.resolve(__dirname, "../../../fixtures/ifc/georeferenced-wall-ifc4.ifc"),
    "utf8",
  );
});

afterAll(() => resetIfcLiteAdapter());

async function readWithout(...types: string[]) {
  const text = wall
    .split("\n")
    .filter((line) => !types.some((type) => line.includes(`= ${type}(`)))
    .join("\n");
  const bytes = new TextEncoder().encode(text).buffer as ArrayBuffer;
  const summary = await ifcLiteAdapter.loadModel({ name: "wall.ifc", bytes });
  return ifcLiteAdapter.getGeoreferencing(summary.id);
}

describe("a file without IfcMapConversion or IfcProjectedCRS", () => {
  it("reports neither, and keeps the site it does have", async () => {
    const view = await readWithout("IFCMAPCONVERSION", "IFCPROJECTEDCRS");

    expect(view.mapConversion).toBeUndefined();
    expect(view.projectedCRS).toBeUndefined();
    expect(view.source).toBe("siteLocation");
    expect(view.site?.latitude).toBeCloseTo(41.55125, 4);
    expect(view.context?.trueNorth).toEqual([0, 1]);

    expect(missingGeoreferencing(view)).toEqual(["IfcProjectedCRS", "IfcMapConversion"]);
    const report = gradeGeoreferencing(view);
    expect(report.level).toBe(40);
    expect(report.isMappable).toBe(false);
  });

  it("reports only the map conversion when the CRS is there", async () => {
    const view = await readWithout("IFCMAPCONVERSION");
    expect(view.projectedCRS?.name).toBe("EPSG:3763");
    expect(missingGeoreferencing(view)).toEqual(["IfcMapConversion"]);
  });

  it("reports only the CRS when the map conversion is there", async () => {
    const view = await readWithout("IFCPROJECTEDCRS");
    expect(view.mapConversion?.eastings).toBe(-40000);
    expect(missingGeoreferencing(view)).toEqual(["IfcProjectedCRS"]);
  });

  it("reports nothing for a file that has both", async () => {
    expect(missingGeoreferencing(await readWithout())).toEqual([]);
  });
});

it("reads the unit of the map coordinates, and its factor to metres", async () => {
  const { projectedCRS } = await readWithout();
  expect(projectedCRS).toMatchObject({ mapUnit: "METRE", mapUnitScale: 1, mapUnitResolved: true });
});
