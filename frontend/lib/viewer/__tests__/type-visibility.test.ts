import { describe, expect, it } from "vitest";

import {
  CUT_COLOUR,
  DEFAULT_TYPE_VISIBILITY,
  withCutColours,
  isSeeThroughType,
  voidCategory,
  typeVisibilityCategory,
} from "../type-visibility";

describe("semantic IFC visibility", () => {
  it("uses the requested first-load defaults", () => {
    expect(DEFAULT_TYPE_VISIBILITY).toMatchObject({
      spaces: false,
      spatialZones: true,
      openings: false,
      excavations: false,
      virtualElements: false,
      site: true,
      annotations: true,
      grids: true,
    });
  });

  it("recognises normalised and STEP-style IFC names", () => {
    expect(typeVisibilityCategory("IfcOpeningElement")).toBe("openings");
    expect(typeVisibilityCategory("IFC_VIRTUAL_ELEMENT")).toBe(
      "virtualElements",
    );
    expect(typeVisibilityCategory("IfcWall")).toBeUndefined();
  });

  it("colours cuts, beneath what a lens gives them", () => {
    const types = new Map([["m#1", "IfcEarthworksCut"], ["m#2", "IfcEarthworksCut"], ["m#3", "IfcWall"]]);
    expect(withCutColours(null, types)).toEqual(new Map([["m#1", CUT_COLOUR], ["m#2", CUT_COLOUR]]));
    expect(withCutColours(new Map([["m#1", "#000000"], ["m#3", "#ffffff"]]), types)).toEqual(
      new Map([["m#1", "#000000"], ["m#2", CUT_COLOUR], ["m#3", "#ffffff"]]),
    );
    expect(withCutColours(null, new Map([["m#3", "IfcWall"]]))).toBeNull();
  });

  it("treats cuts and openings as voids, and only cuts as see-through", () => {
    expect(voidCategory("IfcEarthworksCut")).toBe("excavations");
    expect(voidCategory("IfcOpeningElement")).toBe("openings");
    expect(voidCategory("IfcSpace")).toBeUndefined();
    expect(isSeeThroughType("IfcEarthworksCut")).toBe(true);
    expect(isSeeThroughType("IfcOpeningElement")).toBe(false);
    expect(isSeeThroughType("IfcEarthworksFill")).toBe(false);
  });
});
