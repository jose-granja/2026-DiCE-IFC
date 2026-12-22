import { describe, expect, it } from "vitest";

import { fileHeaderSections, toFileHeader } from "../file-header";

const REVIT = {
  description: ["ViewDefinition [ReferenceView_V1.2]", "Comment [exporter 24.3]"],
  implementationLevel: "2;1",
  name: "José model.ifc",
  timeStamp: "2026-11-15T09:49:02",
  author: [""],
  organization: ["ACME", "UMinho"],
  preprocessorVersion: "DiCE-IFC",
  originatingSystem: "Autodesk - Revit 2024 (ENG) - 24.0.5.432",
  authorization: "",
  schemaIdentifiers: ["IFC4"],
};

describe("toFileHeader", () => {
  it("copies every field, and nothing from the engine's object", () => {
    const header = toFileHeader(REVIT)!;
    expect(header).toEqual(REVIT);
    expect(header.description).not.toBe(REVIT.description);
    expect(header.organization).not.toBe(REVIT.organization);
  });

  it("is undefined for a file the engine read no header from", () => {
    expect(toFileHeader(undefined)).toBeUndefined();
  });

  it("keeps a missing author missing, rather than an empty list", () => {
    expect(toFileHeader({ schemaIdentifiers: ["IFC2X3"] })).toMatchObject({
      description: [],
      author: undefined,
      organization: undefined,
      schemaIdentifiers: ["IFC2X3"],
    });
  });
});

describe("fileHeaderSections", () => {
  const sections = fileHeaderSections(toFileHeader(REVIT)!);
  const field = (key: string) => sections.flatMap((s) => s.fields).find((f) => f.key === key)!;

  it("lists the three records' attributes in the file's order", () => {
    expect(sections.map((s) => s.record)).toEqual(["FILE_DESCRIPTION", "FILE_NAME", "FILE_SCHEMA"]);
    expect(sections.map((s) => s.fields.map((f) => f.stepName))).toEqual([
      ["description", "implementation_level"],
      ["name", "time_stamp", "author", "organization", "preprocessor_version", "originating_system", "authorization"],
      ["schema_identifiers"],
    ]);
  });

  it("gives each list item its own value", () => {
    expect(field("description").values).toEqual(REVIT.description);
    expect(field("organization").values).toEqual(["ACME", "UMinho"]);
    expect(field("originatingSystem").values).toEqual([REVIT.originatingSystem]);
  });

  it("keeps empty fields, with no values, so they show as not given", () => {
    expect(field("author").values).toEqual([]);
    expect(field("authorization").values).toEqual([]);
    expect(fileHeaderSections(toFileHeader({})!).flatMap((s) => s.fields)).toHaveLength(10);
  });
});
