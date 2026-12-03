import { describe, expect, it } from "vitest";

import type { ComparisonEntry, ElementInfo } from "@/lib/ifc/types";

import { diffElementInfo } from "../element-diff";
import { ALL_SHOWN, COMPARISON_COLOURS, comparisonView, entryRef } from "../view";

const entry = (patch: Partial<ComparisonEntry> & Pick<ComparisonEntry, "key" | "state">): ComparisonEntry => ({
  changeKinds: [],
  changedComponents: [],
  ifcType: "IfcWall",
  name: "",
  ...patch,
});

const entries: ComparisonEntry[] = [
  entry({ key: "add", state: "added", headExpressId: 1 }),
  entry({ key: "mod", state: "modified", changeKinds: ["data"], baseExpressId: 2, headExpressId: 12 }),
  entry({ key: "del", state: "deleted", baseExpressId: 3 }),
  entry({ key: "same", state: "unchanged", baseExpressId: 4, headExpressId: 14 }),
];

describe("what a comparison draws", () => {
  it("draws B coloured and ghosted, and of A only what was deleted", () => {
    const view = comparisonView({ entries }, "A", "B");
    expect(view.colours).toEqual(
      new Map([
        ["B#1", COMPARISON_COLOURS.added],
        ["B#12", COMPARISON_COLOURS.modified],
        ["A#3", COMPARISON_COLOURS.deleted],
      ]),
    );
    expect(view.translucent).toEqual(new Set(["B#14"]));
    expect(view.baseModelId).toBe("A");
    // A's modified and unchanged copies are not in it: B draws those.
    expect(view.baseShown).toEqual(new Set(["A#3"]));
    expect(view.hidden.size).toBe(0);
  });

  it("hides a kind of change the user switched off", () => {
    const view = comparisonView({ entries }, "A", "B", { ...ALL_SHOWN, unchanged: false, deleted: false, added: false });
    expect(view.hidden).toEqual(new Set(["B#1", "B#14"]));
    expect(view.baseShown.size).toBe(0);
    expect([...view.colours.keys()]).toEqual(["B#12"]);
    expect(view.translucent.size).toBe(0);
  });

  it("opens a row in the model that draws it", () => {
    expect(entryRef(entries[1], "A", "B")).toEqual({ modelId: "B", expressId: 12 });
    expect(entryRef(entries[2], "A", "B")).toEqual({ modelId: "A", expressId: 3 });
  });
});

const info = (patch: Partial<ElementInfo> = {}): ElementInfo => ({
  attributes: {
    expressId: 1,
    type: "IfcWall",
    globalId: "g",
    name: "Wall",
    description: "",
    objectType: "Basic Wall",
    tag: "",
  },
  propertySets: [
    {
      name: "Pset_WallCommon",
      properties: [
        { name: "IsExternal", value: true },
        { name: "FireRating", value: "EI 60" },
      ],
    },
  ],
  quantities: [{ name: "Qto_WallBaseQuantities", properties: [{ name: "Length", value: 4 }] }],
  typeProperties: [],
  typeObject: { expressId: 9, type: "IfcWallType", attributes: [{ name: "Name", value: "WT-200" }] },
  predefinedType: null,
  typeDrivenAttributes: [],
  materials: [{ expressId: 7, name: "Concrete" }],
  classifications: [],
  ...patch,
});

describe("what changed in one element", () => {
  it("is nothing for the same element", () => {
    expect(diffElementInfo(info(), info())).toEqual([]);
  });

  it("lists changed, added and removed values with their set", () => {
    const after = info({
      attributes: { ...info().attributes!, name: "Wall (revised)" },
      propertySets: [
        {
          name: "Pset_WallCommon",
          properties: [
            { name: "IsExternal", value: false },
            { name: "LoadBearing", value: true },
          ],
        },
      ],
      quantities: [{ name: "Qto_WallBaseQuantities", properties: [{ name: "Length", value: 4.0000000000001 }] }],
      typeObject: { expressId: 9, type: "IfcWallType", attributes: [{ name: "Name", value: "WT-300" }] },
      materials: [{ expressId: 7, name: "Concrete" }, { expressId: 8, name: "Insulation" }],
    });
    expect(diffElementInfo(info(), after)).toEqual([
      { group: "attribute", set: "", name: "Name", before: "Wall", after: "Wall (revised)" },
      { group: "type", set: "", name: "Type", before: "IfcWallType WT-200", after: "IfcWallType WT-300" },
      { group: "property", set: "Pset_WallCommon", name: "IsExternal", before: "true", after: "false" },
      { group: "property", set: "Pset_WallCommon", name: "FireRating", before: "EI 60" },
      { group: "property", set: "Pset_WallCommon", name: "LoadBearing", after: "true" },
      { group: "material", set: "", name: "Materials", before: "Concrete", after: "Concrete, Insulation" },
    ]);
  });
});
