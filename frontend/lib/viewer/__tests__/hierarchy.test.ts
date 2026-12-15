import { describe, expect, it } from "vitest";

import type { SpatialNodeView } from "@/lib/ifc/types";
import { elementSubtreeIds, subtreeRefs, topLevelElements } from "../hierarchy";

const tree: SpatialNodeView = {
  expressId: 1,
  type: "IfcBuildingStorey",
  name: "Level 0",
  elementIds: [10, 11],
  children: [
    {
      expressId: 2,
      type: "IfcSpace",
      name: "Room A",
      elementIds: [11, 12],
      children: [],
    },
  ],
};

describe("subtreeRefs", () => {
  it("includes spatial nodes and all nested elements without duplicates", () => {
    expect(subtreeRefs(tree, "model-a")).toEqual([
      { modelId: "model-a", expressId: 10 },
      { modelId: "model-a", expressId: 11 },
      { modelId: "model-a", expressId: 2 },
      { modelId: "model-a", expressId: 12 },
      { modelId: "model-a", expressId: 1 },
    ]);
  });

  it("puts the clicked node's own ref last, so the property panel reads that node", () => {
    // `selection.at(-1)` is what the property panel shows. Clicking a storey
    // must leave the storey's own ref there, not some element or nested space
    // that traversal happened to visit last.
    const refs = subtreeRefs(tree, "model-a");
    expect(refs.at(-1)).toEqual({ modelId: "model-a", expressId: 1 });
  });

  it("still puts a nested space's own ref last when the space itself is clicked", () => {
    const space = tree.children[0];
    expect(subtreeRefs(space, "model-a")).toEqual([
      { modelId: "model-a", expressId: 11 },
      { modelId: "model-a", expressId: 12 },
      { modelId: "model-a", expressId: 2 },
    ]);
  });
});

describe("subtreeRefs with aggregated parts", () => {
  // A curtain wall (20) contained in the storey, drawn by its plate (21) and
  // its member (22), which are only aggregated into it; the member has a part
  // of its own (23).
  const storey: SpatialNodeView = {
    expressId: 1,
    type: "IfcBuildingStorey",
    name: "Level 0",
    elementIds: [20],
    elementParts: { 20: [21, 22], 22: [23] },
    children: [],
  };

  it("includes every part, at any depth, so hiding a storey hides its curtain walls' panels", () => {
    expect(subtreeRefs(storey, "m").map((ref) => ref.expressId)).toEqual([20, 21, 22, 23, 1]);
  });
});

describe("elementSubtreeIds", () => {
  const parts = { 20: [21, 22], 22: [23], 23: [20] };

  it("lists an element's parts and ends with the element itself", () => {
    expect(elementSubtreeIds(20, parts)).toEqual([21, 22, 23, 20]);
  });

  it("is just the element when it has no parts", () => {
    expect(elementSubtreeIds(30, parts)).toEqual([30]);
  });
});

describe("topLevelElements", () => {
  it("drops an element that is also a part of another one in the same node", () => {
    // Exporters sometimes contain a curtain wall's plates in the storey too;
    // they belong under the wall, not twice.
    expect(
      topLevelElements({
        expressId: 1,
        type: "IfcBuildingStorey",
        name: "Level 0",
        elementIds: [20, 21, 30],
        elementParts: { 20: [21] },
        children: [],
      }),
    ).toEqual([20, 30]);
  });
});
