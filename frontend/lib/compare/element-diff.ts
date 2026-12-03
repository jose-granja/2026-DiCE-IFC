/**
 * What changed in one element between two revisions, value by value.
 *
 * The comparison itself only knows *that* an element's data changed (and in
 * which property set); this reads both revisions' `ElementInfo` and lists each
 * attribute, property and quantity whose value differs, was added or was
 * removed. Pure, so it is tested without a model.
 */

import type { ElementInfo, PropertySetView, PropertyValue } from "@/lib/ifc/types";

export type ElementChangeGroup = "attribute" | "property" | "quantity" | "typeProperty" | "type" | "material" | "classification";

export type ElementChange = {
  group: ElementChangeGroup;
  /** The property or quantity set; empty for attributes, type, materials. */
  set: string;
  name: string;
  /** `undefined` when the value is absent in that revision. */
  before?: string;
  after?: string;
};

function format(value: PropertyValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "";
  if (typeof value === "number") return String(Number(value.toPrecision(12)));
  return String(value);
}

function flatten(sets: PropertySetView[]): Map<string, { set: string; name: string; value: string | undefined }> {
  const out = new Map<string, { set: string; name: string; value: string | undefined }>();
  for (const set of sets) {
    for (const property of set.properties) {
      const value = property.values?.length ? property.values.join(", ") : format(property.value);
      out.set(`${set.name}\u0000${property.name}`, { set: set.name, name: property.name, value });
    }
  }
  return out;
}

function compareSets(group: ElementChangeGroup, before: PropertySetView[], after: PropertySetView[], into: ElementChange[]) {
  const a = flatten(before);
  const b = flatten(after);
  for (const [id, row] of a) {
    const other = b.get(id);
    if (!other) into.push({ group, set: row.set, name: row.name, before: row.value });
    else if (other.value !== row.value) into.push({ group, set: row.set, name: row.name, before: row.value, after: other.value });
  }
  for (const [id, row] of b) {
    if (!a.has(id)) into.push({ group, set: row.set, name: row.name, after: row.value });
  }
}

function compareLists(group: ElementChangeGroup, name: string, before: string[], after: string[], into: ElementChange[]) {
  const a = [...new Set(before)].sort();
  const b = [...new Set(after)].sort();
  if (a.join("\u0000") === b.join("\u0000")) return;
  into.push({ group, set: "", name, before: a.join(", ") || undefined, after: b.join(", ") || undefined });
}

const ATTRIBUTES = ["name", "description", "objectType", "tag"] as const;
const ATTRIBUTE_NAMES: Record<(typeof ATTRIBUTES)[number], string> = {
  name: "Name",
  description: "Description",
  objectType: "ObjectType",
  tag: "Tag",
};

export function diffElementInfo(before: ElementInfo, after: ElementInfo): ElementChange[] {
  const changes: ElementChange[] = [];

  const a = before.attributes;
  const b = after.attributes;
  if (a?.type !== b?.type) {
    changes.push({ group: "attribute", set: "", name: "Class", before: a?.type, after: b?.type });
  }
  for (const attribute of ATTRIBUTES) {
    const was = a?.[attribute] || undefined;
    const is = b?.[attribute] || undefined;
    if (was !== is) changes.push({ group: "attribute", set: "", name: ATTRIBUTE_NAMES[attribute], before: was, after: is });
  }
  const wasPredefined = before.predefinedType?.value;
  const isPredefined = after.predefinedType?.value;
  if (wasPredefined !== isPredefined) {
    changes.push({ group: "attribute", set: "", name: "PredefinedType", before: wasPredefined, after: isPredefined });
  }

  const typeName = (info: ElementInfo) => {
    if (!info.typeObject) return undefined;
    const name = info.typeObject.attributes.find((attribute) => attribute.name === "Name")?.value;
    return name === undefined ? info.typeObject.type : `${info.typeObject.type} ${String(name)}`;
  };
  const wasType = typeName(before);
  const isType = typeName(after);
  if (wasType !== isType) changes.push({ group: "type", set: "", name: "Type", before: wasType, after: isType });

  compareSets("property", before.propertySets, after.propertySets, changes);
  compareSets("quantity", before.quantities, after.quantities, changes);
  compareSets("typeProperty", before.typeProperties, after.typeProperties, changes);

  compareLists("material", "Materials", before.materials.map((m) => m.name), after.materials.map((m) => m.name), changes);
  compareLists(
    "classification",
    "Classifications",
    before.classifications.map((c) => [c.system, c.code].filter(Boolean).join(" ")),
    after.classifications.map((c) => [c.system, c.code].filter(Boolean).join(" ")),
    changes,
  );

  return changes;
}
