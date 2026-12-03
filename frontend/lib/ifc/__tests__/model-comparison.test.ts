import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ifcLiteAdapter } from "../ifc-lite-adapter";
import type { ModelComparison, ModelFingerprints } from "../types";

const FIXTURES = path.resolve(__dirname, "../../../fixtures/ifc");

/**
 * The clash fixture, and a later revision of it written by hand:
 *
 *   - Wall A (AC…) renamed "Wall A (revised)"           → modified, data
 *   - Slab far away (DC…) moved 2 m along x            → modified, geometry
 *   - Pipe (CC…) removed                               → deleted
 *   - A new column (EC…) placed on the storey           → added
 *   - Duct (BC…) untouched                              → unchanged
 */
function revise(original: string): string {
  const replaceOnce = (text: string, from: string, to: string) => {
    if (!text.includes(from)) throw new Error(`fixture changed: ${from}`);
    return text.replace(from, to);
  };
  let text = original;
  text = replaceOnce(text, "'Wall A'", "'Wall A (revised)'");
  text = replaceOnce(text, "#136= IFCCARTESIANPOINT((20.0,0.0,0.0));", "#136= IFCCARTESIANPOINT((22.0,0.0,0.0));");
  text = replaceOnce(text, "(#109,#119,#129,#139),#54);", "(#109,#119,#139,#209),#54);");
  text = replaceOnce(text, "#153= IFCRELASSOCIATESMATERIAL('MATREL00000000000000B',#5,$,$,(#119,#129),#151);", "#153= IFCRELASSOCIATESMATERIAL('MATREL00000000000000B',#5,$,$,(#119),#151);");
  text = text.replace(/^#129= IFCPIPESEGMENT.*$/m, "");
  text = replaceOnce(
    text,
    "ENDSEC;\nEND-ISO-10303-21;",
    [
      "#200= IFCRECTANGLEPROFILEDEF(.AREA.,'P',#91,0.3,0.3);",
      "#201= IFCEXTRUDEDAREASOLID(#200,#102,#11,3.0);",
      "#202= IFCSHAPEREPRESENTATION(#16,'Body','SweptSolid',(#201));",
      "#203= IFCPRODUCTDEFINITIONSHAPE($,$,(#202));",
      "#204= IFCCARTESIANPOINT((10.0,5.0,0.0));",
      "#205= IFCAXIS2PLACEMENT3D(#204,$,$);",
      "#206= IFCLOCALPLACEMENT(#53,#205);",
      "#209= IFCCOLUMN('EC00000000000000000000',#5,'New column',$,$,#206,#203,$,.COLUMN.);",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n"),
  );
  return text;
}

async function load(name: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  return ifcLiteAdapter.loadModel({ name, bytes: bytes.buffer as ArrayBuffer });
}

describe("comparing two revisions of a model", () => {
  let baseId: string;
  let headId: string;
  let base: ModelFingerprints;
  let head: ModelFingerprints;

  beforeAll(async () => {
    const original = (await readFile(path.join(FIXTURES, "clash-ifc4.ifc"), "utf8")).replace(/\r\n/g, "\n");
    baseId = (await load("v1.ifc", original)).id;
    headId = (await load("v2.ifc", revise(original))).id;
    base = await ifcLiteAdapter.getComparisonFingerprints(baseId);
    head = await ifcLiteAdapter.getComparisonFingerprints(headId);
  });

  afterAll(async () => {
    await ifcLiteAdapter.unloadModel(baseId);
    await ifcLiteAdapter.unloadModel(headId);
  });

  const byKey = (comparison: ModelComparison) => new Map(comparison.entries.map((entry) => [entry.key, entry]));

  it("fingerprints every placed element, with its geometry and storey", () => {
    expect(base.elements.map((element) => element.key).sort()).toEqual([
      "AC00000000000000000000",
      "BC00000000000000000000",
      "CC00000000000000000000",
      "DC00000000000000000000",
    ]);
    for (const element of base.elements) {
      expect(element.geometryHash).toBeTruthy();
      expect(element.container).toBe("DiCE-IFC Clash Fixture/Site/Building/Level 0 — Ground floor");
    }
  });

  it("classifies added, deleted, modified and unchanged elements", async () => {
    const comparison = await ifcLiteAdapter.compareModels(base, head, { scope: "both", matchByContent: false });
    expect(comparison.counts).toEqual({ added: 1, deleted: 1, modified: 2, unchanged: 1 });
    const entries = byKey(comparison);
    expect(entries.get("AC00000000000000000000")).toMatchObject({
      state: "modified",
      changeKinds: ["data"],
      changedComponents: ["attr:core"],
      name: "Wall A (revised)",
    });
    expect(entries.get("DC00000000000000000000")).toMatchObject({ state: "modified", changeKinds: ["geometry"] });
    expect(entries.get("CC00000000000000000000")).toMatchObject({ state: "deleted", baseExpressId: 129, headExpressId: undefined });
    expect(entries.get("EC00000000000000000000")).toMatchObject({ state: "added", ifcType: "IfcColumn", headExpressId: 209 });
    expect(entries.get("BC00000000000000000000")).toMatchObject({ state: "unchanged", baseExpressId: 119, headExpressId: 119 });
  });

  it("narrows what counts as a change by scope", async () => {
    const data = byKey(await ifcLiteAdapter.compareModels(base, head, { scope: "data", matchByContent: false }));
    expect(data.get("DC00000000000000000000")?.state).toBe("unchanged");
    expect(data.get("AC00000000000000000000")?.state).toBe("modified");

    const geometry = byKey(await ifcLiteAdapter.compareModels(base, head, { scope: "geometry", matchByContent: false }));
    expect(geometry.get("DC00000000000000000000")?.state).toBe("modified");
    expect(geometry.get("AC00000000000000000000")?.state).toBe("unchanged");
  });

  it("pairs a re-GUIDed element by its content instead of reporting it deleted and added", async () => {
    const regenerated: ModelFingerprints = {
      ...base,
      elements: base.elements.map((element) =>
        element.key === "BC00000000000000000000" ? { ...element, key: "ZZ00000000000000000000" } : element,
      ),
    };
    const byGlobalId = await ifcLiteAdapter.compareModels(regenerated, head, { scope: "both", matchByContent: false });
    expect(byGlobalId.counts.deleted).toBe(2);

    const byContent = await ifcLiteAdapter.compareModels(regenerated, head, { scope: "both", matchByContent: true });
    expect(byContent.counts).toEqual({ added: 1, deleted: 1, modified: 2, unchanged: 1 });
    expect(byKey(byContent).get("BC00000000000000000000")).toMatchObject({
      state: "unchanged",
      contentMatch: "renamed",
      baseExpressId: 119,
      headExpressId: 119,
    });
  });

  it("leaves excluded classes out on both sides", async () => {
    const comparison = await ifcLiteAdapter.compareModels(base, head, {
      scope: "both",
      matchByContent: false,
      excludeTypes: ["IfcColumn", "IfcPipeSegment"],
    });
    expect(comparison.counts).toEqual({ added: 0, deleted: 0, modified: 2, unchanged: 1 });
    expect(comparison.excludedTypes.sort()).toEqual(["IFCCOLUMN", "IFCPIPESEGMENT"]);
  });
});
