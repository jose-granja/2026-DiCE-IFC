/**
 * A model's STEP header — FILE_DESCRIPTION, FILE_NAME and FILE_SCHEMA — as
 * the Models panel shows it.
 *
 * The engine reads the header and decodes its strings (`\X2\00E9\X0\` → é);
 * this module only copies it into our own type, so nothing outside the adapter
 * depends on the engine's shape (§5), and lays it out field by field.
 */

import type { FileHeader } from "./types";

/** The engine's header, structurally: what `toFileHeader` reads. */
type SourceHeaderLike = {
  description?: readonly string[];
  implementationLevel?: string;
  name?: string;
  timeStamp?: string;
  author?: readonly string[];
  organization?: readonly string[];
  preprocessorVersion?: string;
  originatingSystem?: string;
  authorization?: string;
  schemaIdentifiers?: readonly string[];
};

/** A plain copy, safe to send across the worker boundary. */
export function toFileHeader(source: SourceHeaderLike | undefined): FileHeader | undefined {
  if (!source) return undefined;
  return {
    description: [...(source.description ?? [])],
    implementationLevel: source.implementationLevel,
    name: source.name,
    timeStamp: source.timeStamp,
    author: source.author ? [...source.author] : undefined,
    organization: source.organization ? [...source.organization] : undefined,
    preprocessorVersion: source.preprocessorVersion,
    originatingSystem: source.originatingSystem,
    authorization: source.authorization,
    schemaIdentifiers: [...(source.schemaIdentifiers ?? [])],
  };
}

export type FileHeaderRecord = "FILE_DESCRIPTION" | "FILE_NAME" | "FILE_SCHEMA";

/** Message keys under `viewer.modelList.header.fields`. */
export type FileHeaderFieldKey =
  | "description"
  | "implementationLevel"
  | "name"
  | "timeStamp"
  | "author"
  | "organization"
  | "preprocessorVersion"
  | "originatingSystem"
  | "authorization"
  | "schemaIdentifiers";

export type FileHeaderField = {
  key: FileHeaderFieldKey;
  /** The attribute's name in ISO 10303-21, as a reader of the file sees it. */
  stepName: string;
  /** Its values; empty when the file leaves it out, writes `$` or `''`. */
  values: string[];
};

export type FileHeaderSection = { record: FileHeaderRecord; fields: FileHeaderField[] };

const list = (values: readonly string[] | undefined) =>
  (values ?? []).filter((value) => value.trim() !== "");
const one = (value: string | undefined) => list(value === undefined ? [] : [value]);

/**
 * Every attribute of the three header records, in the file's order, empty
 * ones included: an empty author or originating system is worth seeing, since
 * buildingSMART's header check reports it.
 */
export function fileHeaderSections(header: FileHeader): FileHeaderSection[] {
  return [
    {
      record: "FILE_DESCRIPTION",
      fields: [
        { key: "description", stepName: "description", values: list(header.description) },
        { key: "implementationLevel", stepName: "implementation_level", values: one(header.implementationLevel) },
      ],
    },
    {
      record: "FILE_NAME",
      fields: [
        { key: "name", stepName: "name", values: one(header.name) },
        { key: "timeStamp", stepName: "time_stamp", values: one(header.timeStamp) },
        { key: "author", stepName: "author", values: list(header.author) },
        { key: "organization", stepName: "organization", values: list(header.organization) },
        { key: "preprocessorVersion", stepName: "preprocessor_version", values: one(header.preprocessorVersion) },
        { key: "originatingSystem", stepName: "originating_system", values: one(header.originatingSystem) },
        { key: "authorization", stepName: "authorization", values: one(header.authorization) },
      ],
    },
    {
      record: "FILE_SCHEMA",
      fields: [{ key: "schemaIdentifiers", stepName: "schema_identifiers", values: list(header.schemaIdentifiers) }],
    },
  ];
}
