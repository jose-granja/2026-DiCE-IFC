import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ifcLiteAdapter } from "../ifc-lite-adapter";
import type { ModelSummary, SpatialNodeView } from "../types";

/**
 * A cut or an opening is contained nowhere: only `IfcRelVoidsElement` says
 * where it belongs, so the tree lists it under the element it voids.
 */

const FIXTURE = path.resolve(__dirname, "../../../fixtures/ifc/earthworks-ifc4x3.ifc");

let model: ModelSummary;
beforeAll(async () => {
  const buffer = await readFile(FIXTURE);
  model = await ifcLiteAdapter.loadModel({
    name: "earthworks-ifc4x3.ifc",
    bytes: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  });
});
afterAll(() => ifcLiteAdapter.unloadModel(model.id));

describe("voids in the spatial tree", () => {
  it("lists cuts under their terrain and openings under their wall", async () => {
    const byName = new Map(
      (await ifcLiteAdapter.getEntities(model.id, {
        types: ["IfcGeographicElement", "IfcEarthworksCut", "IfcWall", "IfcOpeningElement"],
      })).map((entity) => [entity.name, entity.expressId]),
    );
    const id = (name: string) => byName.get(name)!;
    const voids: Record<number, number[]> = {};
    const walk = (node: SpatialNodeView) => {
      Object.assign(voids, node.elementVoids);
      node.children.forEach(walk);
    };
    walk(await ifcLiteAdapter.getSpatialTree(model.id));
    expect(voids).toEqual({
      [id("Terrain")]: [id("Cut A"), id("Cut B")],
      [id("Wall")]: [id("Opening")],
    });
  });

  it("does not make them things to filter or count by", async () => {
    const facets = await ifcLiteAdapter.getFilterFacets(model.id);
    expect(facets.classes.map((entry) => entry.value).sort()).toEqual([
      "IfcEarthworksFill",
      "IfcGeographicElement",
      "IfcWall",
    ]);
  });
});
