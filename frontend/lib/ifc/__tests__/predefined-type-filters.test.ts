/**
 * Everything that filters or groups by predefined type reads the one the
 * properties panel shows (`effectivePredefinedType`): the type's first, then
 * the element's own. A USERDEFINED one is matched as "USERDEFINED".
 *
 * `fixtures/ids/predefined-types/make.py` lists what each wall of the model
 * (C01, C02…) and its type have.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { ifcLiteAdapter, resetIfcLiteAdapter } from "../ifc-lite-adapter";
import { EMPTY_ELEMENT_FILTER, type QuantityQueryFilters } from "../types";

const buffer = await readFile(path.resolve(__dirname, "../../../fixtures/ifc/predefined-types-ifc4.ifc"));
const { id } = await ifcLiteAdapter.loadModel({
  name: "predefined-types-ifc4.ifc",
  bytes: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
});

afterAll(() => resetIfcLiteAdapter());

/** The walls each value stands for. C05 has none: only an ObjectType. */
const WALLS: Record<string, string[]> = {
  STANDARD: ["C01", "C12", "C14"], // C01 and C12 only through their type
  SOLIDWALL: ["C04"], // the type's, over its own PARTITIONING
  PARTITIONING: [],
  USERDEFINED: ["C02", "C03", "C07", "C09", "C13"],
  NOTDEFINED: ["C08", "C10"], // C10 only through its type
};

const FILTERS: QuantityQueryFilters = {
  classes: ["IfcWall"],
  predefinedTypes: [],
  objectTypes: [],
  materials: [],
  properties: [],
};

describe("predefined types set on the type", () => {
  it.each(Object.entries(WALLS))("selectElements finds the walls that are %s", async (value, walls) => {
    const found = await ifcLiteAdapter.selectElements(id, {
      ...EMPTY_ELEMENT_FILTER,
      classes: ["IfcWall"],
      predefinedTypes: [value],
    });
    expect(found.map((element) => element.name).sort()).toEqual(walls);
  });

  it.each(Object.entries(WALLS))("a quantity query counts the walls that are %s, and says so", async (value, walls) => {
    const { rows } = await ifcLiteAdapter.evaluateQuantityQuery(id, {
      filters: { ...FILTERS, predefinedTypes: [value] },
      sources: [{ id: "a", alias: "a", kind: "count" }],
    });
    expect(rows.map((row) => row.name).sort()).toEqual(walls);
    expect(rows.every((row) => row.predefinedType === value)).toBe(true);
  });

  it("groups the walls by it", async () => {
    const walls = new Map(
      (await ifcLiteAdapter.selectElements(id, { ...EMPTY_ELEMENT_FILTER, classes: ["IfcWall"] })).map((wall) => [
        wall.expressId,
        wall.name,
      ]),
    );
    const groups = await ifcLiteAdapter.groupElementsByValue(id, { kind: "predefinedType" });
    const ours = Object.fromEntries(
      groups
        .map((group) => [group.value, group.expressIds.flatMap((wall) => walls.get(wall) ?? []).sort()] as const)
        .filter(([, names]) => names.length > 0),
    );
    expect(ours).toEqual(Object.fromEntries(Object.entries(WALLS).filter(([, names]) => names.length > 0)));
  });

  it("suggests the values a filter finds, not the ones a type overrides", async () => {
    const { predefinedTypes } = await ifcLiteAdapter.getVocabulary(id);
    expect(predefinedTypes).toEqual(expect.arrayContaining(["NOTDEFINED", "SOLIDWALL", "STANDARD", "USERDEFINED"]));
    expect(predefinedTypes).not.toContain("PARTITIONING");
  });
});
