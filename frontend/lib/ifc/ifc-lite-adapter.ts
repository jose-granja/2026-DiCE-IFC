/**
 * IFC-lite implementation of `IfcEngineAdapter`.
 *
 * This is the ONLY file in the app allowed to import `@ifc-lite/*`. If a second
 * one appears, the swap point described in `docs/adr/001-ifc-engine.md` is gone.
 *
 * Designed to run inside a Web Worker: it holds parsed stores in a module-level
 * map keyed by `ModelId`, and every method is async so the Comlink wrapper is a
 * pass-through.
 */

import {
  IfcParser,
  extractEntityAttributesOnDemand,
  extractAllEntityAttributes,
  extractPropertiesOnDemand,
  extractGeoreferencingOnDemand,
  extractClassificationSystemsOnDemand,
  extractAllMaterialsOnDemand,
  extractClassificationsOnDemand,
  extractQuantitiesOnDemand,
  extractTypePropertiesOnDemand,
  extractGroupMembersOnDemand,
  extractProjectUnits,
  measureUnit,
  resolveAllMaterialDefIds,
  collectMaterialLeaves,
  getMaterialDisplay,
  extractMaterialPropertiesForMaterialId,
  computeAngleToGridNorth,
  getAttributeNamesAcrossSchemas,
  getAttributeTypeForSchema,
  normalizeIfcTypeName,
  type IfcDataStore,
  type ProjectUnits,
} from "@ifc-lite/parser";
import {
  IfcTypeEnum,
  isEntitySubtypeOf,
  RelationshipType,
  type IfcAttributeValue,
  type SpatialNode,
} from "@ifc-lite/data";
import { GeometryProcessor } from "@ifc-lite/geometry";
import type { AABB as IfcLiteAabb, RtcFrame, Vec3 as IfcLiteVec3 } from "@ifc-lite/geometry";
import { toFileHeader } from "./file-header";
import { collectAnnotations, emptyAnnotations } from "./annotations";
import { collectGrids, emptyGrids } from "./grids";
import { MutablePropertyView, StoreEditor } from "@ifc-lite/mutations";
import { StepExporter } from "@ifc-lite/export";
import {
  buildComponentFingerprints,
  buildDataFingerprint,
  diffModels,
  initDiff,
  type DataFingerprintInput,
  type EntityFingerprint,
} from "@ifc-lite/diff";
import { checkFacet, matchConstraint, formatConstraint, createTranslationService, validateIDS, type IDSConstraint, type IDSDocument } from "@ifc-lite/ids";
import { createDataAccessor, narrowSchemaVersion, resolveEntityMeasureScales } from "@ifc-lite/ids/bridge";

import type { EngineIdsDocument } from "./ids-document";
import {
  UnknownModelError,
  type EditableAttribute,
  type ElementFilter,
  type ElementMatch,
  type EntityQuery,
  type Aabb,
  type AnnotationGeometry,
  type GridGeometry,
  type EntitySummary,
  type GeometryOptions,
  type GeoreferencePatch,
  type GeoreferenceView,
  type IfcEngineAdapter,
  type IfcSchemaVersion,
  type ComparisonEntry,
  type ComparisonFingerprint,
  type ComparisonOptions,
  type ComparisonState,
  type ContentMatchKind,
  type ModelComparison,
  type ModelFingerprints,
  type LoadModelInput,
  type LoadModelOptions,
  type ModelGeometry,
  type ModelId,
  type ElementInfo,
  type MaterialDetailView,
  type MaterialRef,
  type TypeObjectView,
  type SurfaceMaterialEntry,
  type PropertyValue,
  type FilterFacets,
  type FilterFacetValue,
  type ElementGroupSource,
  type ModelVocabulary,
  type IdsModelReport,
  type IdsPropertyView,
  type IdsSpecificationResultView,
  type IdsValidationOptions,
  type MeshTextureView,
  type MeshView,
  type ModelSummary,
  type PropertySetView,
  type QuantityQuery,
  type QuantityQueryResult,
  type RepresentationContextView,
  type SiteLocationView,
  type SpatialNodeView,
  type StepExportOptions,
  type StepExportResult,
  type Vec3,
  type VocabularyOptions,
} from "./types";
import { effectivePredefinedType, effectiveTypeDrivenAttributes, ifctesterPredefinedType } from "./predefined-type";
import {
  asFiniteNumber,
  compileQuantityExpression,
  findSetValue,
  matchesPropertyCondition,
} from "./quantity-query";
import { writeSiteLocation } from "./step-site";
import { compileTextMatcher, compileTextMatchers, matchesAnyText } from "./text-match";
import {
  compileClassificationFilter,
  matchesClassification,
} from "./classification-filter";
import {
  compileElementFilter,
  isEmptyElementFilter,
  matchesClass,
  matchesElementFilter,
} from "./element-filter";


/**
 * Append every element of `source` to `target`.
 *
 * Not `target.push(...source)`: spreading puts each element on the call stack
 * as an argument, and a single entity type in a real building (cartesian
 * points, faces) runs to hundreds of thousands — "Maximum call stack size
 * exceeded" from a plain lookup.
 */
function appendAll<T>(target: T[], source: Iterable<T>): void {
  for (const item of source) target.push(item);
}

/**
 * Every material an element is made of, as name and category: the material
 * itself, and the ones inside its layers, profiles, constituents and lists.
 * A layered wall's category lives on the layers' materials, not on the set.
 */
function flattenMaterials(
  infos: ReturnType<typeof extractAllMaterialsOnDemand>,
): Array<{ name?: string; category?: string }> {
  const out: Array<{ name?: string; category?: string }> = [];
  for (const info of infos) {
    out.push({ name: info.name, category: info.category });
    for (const layer of info.layers ?? []) {
      out.push({ name: layer.materialName, category: layer.materialCategory ?? layer.category });
    }
    for (const profile of info.profiles ?? []) {
      out.push({ name: profile.materialName, category: profile.materialCategory ?? profile.category });
    }
    for (const constituent of info.constituents ?? []) {
      out.push({
        name: constituent.materialName,
        category: constituent.materialCategory ?? constituent.category,
      });
    }
    for (const member of info.materials ?? []) {
      out.push({ name: member.name, category: member.category });
    }
  }
  return out;
}

type LoadedModel = {
  summary: ModelSummary;
  store: IfcDataStore;
  view: MutablePropertyView;
  editor: StoreEditor;
  /** Staged georeferencing edits, applied at export time. */
  georefPatch: GeoreferencePatch | null;
  /** Lazily resolved, then cached — see `projectUnitsFor`. */
  projectUnits?: ProjectUnits;
};

const models = new Map<ModelId, LoadedModel>();

let nextModelSeq = 0;

/**
 * This adapter instance's own mark. Models are parsed in a *pool* of workers
 * (`lib/workers/pool.ts`), each with its own counter, so a counter and a name
 * alone collide: two `.ifczip`s wrapping a `model.ifc` — the same file before
 * and after a co-signature, say — opened together were both `m1:model.ifc`,
 * and the viewer's store wrote each one's results onto both rows.
 */
const instanceTag = crypto.randomUUID().slice(0, 8);

function mint(name: string): ModelId {
  nextModelSeq += 1;
  // Readable in logs; unique across every worker in the session.
  return `m${nextModelSeq}-${instanceTag}:${name}`;
}

const placedCache = new WeakMap<IfcDataStore, Set<number>>();

/**
 * The product occurrences a filter, a quantity, a lens or a clash group may pick:
 * what the model places in its spatial structure.
 *
 * Mostly that is containment — a wall in a storey — plus spaces, which are
 * spatial nodes themselves. But IFC 4.3 places some products another way: an
 * `IfcAlignment` is aggregated under the project and only *referenced* in the
 * site (`IfcRelReferencedInSpatialStructure`), never contained. And a part is
 * placed through its whole: a bridge pier is an `IfcElementAssembly` contained
 * in an `IfcBridgePart`, and its column, footing and piles are only aggregated
 * into the assembly. Counting containment alone left all of those unselectable
 * — in the class list, and as a clash group that selected nothing (Viadotto
 * Acerno: every column, footing and pile). So also:
 *
 *   - anything referenced in a spatial element,
 *   - non-spatial products aggregated under the project, and
 *   - the parts (aggregated or nested) of anything placed, at any depth.
 *
 * Type objects stay out (none is placed), so `IfcWall*` does not also pick
 * `IfcWallType`; so do the site, building and storeys themselves. Empty when the
 * file has no spatial structure at all: callers then fall back to every entity,
 * because a filter over nothing is worse than a filter over too much. Cached per
 * store — relationships do not change while a model is open.
 */
function placedProducts(store: IfcDataStore): Set<number> {
  const cached = placedCache.get(store);
  if (cached) return cached;
  const placed = new Set<number>();
  const hierarchy = store.spatialHierarchy;
  if (hierarchy) {
    // Through `toSpatialNodeView`, the same conversion `getSpatialTree`
    // uses. Reading `store.spatialHierarchy` raw was once the mistake: its
    // shape is the engine's, not the view's, so a walk silently found nothing.
    const project = toSpatialNodeView(hierarchy.project);
    const spatial = new Set<number>();
    const walk = (node: SpatialNodeView) => {
      spatial.add(node.expressId);
      if (node.type === "IfcSpace") placed.add(node.expressId);
      for (const id of node.elementIds) placed.add(id);
      for (const child of node.children) walk(child);
    };
    walk(project);

    const graph = store.relationships;
    if (graph) {
      for (const id of spatial) {
        for (const element of graph.getRelated(id, RelationshipType.ReferencedInSpatialStructure, "forward")) {
          placed.add(element);
        }
      }
      // Wholes first — everything placed so far, and the project's own
      // products — then their parts, and the parts' parts. `Aggregates` also
      // records `IfcRelNests`. Spatial elements are never parts here: a storey
      // aggregated into a building is structure, not something to pick.
      const queue = [
        ...placed,
        ...graph.getRelated(project.expressId, RelationshipType.Aggregates, "forward").filter((id) => !spatial.has(id)),
      ];
      const expanded = new Set<number>();
      while (queue.length > 0) {
        const id = queue.pop()!;
        if (expanded.has(id)) continue;
        expanded.add(id);
        placed.add(id);
        for (const part of graph.getRelated(id, RelationshipType.Aggregates, "forward")) {
          if (!spatial.has(part) && !expanded.has(part)) queue.push(part);
        }
      }
    }
  }
  placedCache.set(store, placed);
  return placed;
}

function must(modelId: ModelId): LoadedModel {
  const model = models.get(modelId);
  if (!model) throw new UnknownModelError(modelId);
  return model;
}

/**
 * The file's own declared units (`IfcUnitAssignment`), resolved once per
 * model and cached — `extractProjectUnits` reads the unit-assignment entities
 * from the source bytes, so there is no reason to repeat that for every
 * property row of every selection.
 */
function projectUnitsFor(model: LoadedModel): ProjectUnits {
  if (!model.projectUnits) {
    model.projectUnits = extractProjectUnits(
      model.store.source,
      model.store.entityIndex,
    );
  }
  return model.projectUnits;
}

/** The display unit symbol for a property/quantity's IFC measure type, when it has one. */
function unitFor(units: ProjectUnits, measureType: string | undefined): string | undefined {
  if (!measureType) return undefined;
  return units.unitForMeasure(measureType)?.symbol;
}

/**
 * `IfcPhysicalQuantity` subtype, as the numeric ordinal `quantity.type` in
 * `extractQuantitiesOnDemand`'s result — confirmed empirically against the
 * engine's `QuantityKind` union (`'LENGTH' | 'AREA' | 'VOLUME' | 'COUNT' |
 * 'WEIGHT' | 'TIME'`), which is declared in this same order. Unlike a
 * property, a quantity carries no `dataType` string of its own — this is what
 * maps its kind onto the measure type `ProjectUnits.unitForMeasure` expects.
 * `IfcQuantityWeight` measures mass (IFC's own naming, not physical weight).
 */
const QUANTITY_KIND_MEASURE = [
  "IfcLengthMeasure",
  "IfcAreaMeasure",
  "IfcVolumeMeasure",
  "IfcCountMeasure",
  "IfcMassMeasure",
  "IfcTimeMeasure",
] as const;

/**
 * The occurrence's type object and its own attributes, for the Properties
 * panel's Type tab. Found through the relationship rather than through
 * `extractTypePropertiesOnDemand`, which answers null for a type that has no
 * property sets — and a type with only attributes (Name, PredefinedType,
 * ElementType…) is the common case for many exporters.
 *
 * `extractAllEntityAttributes` names the slots from the schema but leaves out
 * GlobalId (with the references), so that is read from the root attributes
 * and put first, as on the occurrence's own Attributes tab.
 */
/** Raw STEP tokens (`IFCWALLTYPE`) of the classes in the model that are type objects, per store. */
const typeObjectClassCache = new WeakMap<IfcDataStore, Promise<Set<string>>>();
function typeObjectClasses(store: IfcDataStore): Promise<Set<string>> {
  let classes = typeObjectClassCache.get(store);
  if (!classes) {
    const version = narrowSchemaVersion(store.schemaVersion);
    classes = Promise.all(
      [...store.entityIndex.byType.keys()].map(async (token) =>
        (await isEntitySubtypeOf(version, token, "IfcTypeObject")) ? token : null,
      ),
    ).then((tokens) => new Set(tokens.filter((token): token is string => token !== null)));
    typeObjectClassCache.set(store, classes);
  }
  return classes;
}

/**
 * The engine's IDS accessor, reading PredefinedType as ifctester does
 * (`ifctesterPredefinedType`). The engine's own reading follows the schema's
 * prose and fails what ifctester passes: an ObjectType with no
 * PredefinedType, an ElementType with no PredefinedType, and a USERDEFINED
 * type naming nothing. Its two methods are replaced on the object itself,
 * because the engine's partOf facet calls them through it.
 *
 * The engine matches a predefinedType against the enumeration value or the
 * user-defined name (`matchPredefinedType`), so a user-defined one is handed
 * over as `USERDEFINED` and its name, which passes "USERDEFINED" as
 * ifctester's `is_userdefined_type` does, and the name as its
 * `get_predefined_type` does.
 *
 * One ifctester quirk is not copied: it takes any requirement that accepts
 * the word "USERDEFINED" (a pattern like `[A-Z]+`) as asking for a
 * user-defined type, so such a pattern fails every STANDARD wall. Here it
 * matches the value.
 */
async function idsAccessor(store: IfcDataStore): Promise<ReturnType<typeof createDataAccessor>> {
  const accessor = createDataAccessor(store);
  const typeClasses = await typeObjectClasses(store);
  const cache = new Map<number, ReturnType<typeof ifctesterPredefinedType>>();
  const resolve = (expressId: number) => {
    let found = cache.get(expressId);
    if (!found) {
      const own = extractAllEntityAttributes(store, expressId);
      const token = store.getEntity(expressId)?.type ?? "";
      const typeId = typeClasses.has(token)
        ? expressId
        : store.relationships?.getRelated(expressId, RelationshipType.DefinesByType, "inverse")[0];
      const type = typeId === undefined ? null : typeId === expressId ? own : extractAllEntityAttributes(store, typeId);
      found = ifctesterPredefinedType(own, type);
      cache.set(expressId, found);
    }
    return found;
  };
  accessor.getPredefinedTypeRaw = (expressId) => {
    const { value, userDefined } = resolve(expressId);
    return userDefined ? "USERDEFINED" : value;
  };
  accessor.getObjectType = (expressId) => resolve(expressId).value;
  // partOf compares a parent's `get_predefined_type` alone, with no USERDEFINED
  // shortcut: a parent named "Frame" is "Frame", not "USERDEFINED".
  const ancestors = accessor.getAncestors?.bind(accessor);
  if (ancestors) {
    accessor.getAncestors = (expressId, relationType) =>
      ancestors(expressId, relationType).map((parent) => {
        const { value } = resolve(parent.expressId);
        return { ...parent, predefinedType: value, objectType: value };
      });
  }
  return accessor;
}

/**
 * Reads the `PredefinedType` that filters, groups and suggestions go by: the
 * one the properties panel shows (`effectivePredefinedType`), so the type's
 * before the element's own. It is the enumeration value, "USERDEFINED" rather
 * than the text naming it, and "" when neither has one. Make one reader per
 * walk over a model: it reads each type object once, however many elements
 * share it.
 */
function predefinedTypeReader(store: IfcDataStore): (expressId: number) => string {
  const types = new Map<number, Parameters<typeof effectivePredefinedType>[1]>();
  return (expressId) => {
    const typeId = store.relationships?.getRelated(expressId, RelationshipType.DefinesByType, "inverse")[0];
    let type = typeId === undefined ? null : types.get(typeId);
    if (type === undefined && typeId !== undefined) {
      const entity = store.getEntity(typeId);
      type = entity ? { type: entity.type, attributes: extractAllEntityAttributes(store, typeId) } : null;
      types.set(typeId, type);
    }
    return effectivePredefinedType(extractAllEntityAttributes(store, expressId), type ?? null)?.enumValue ?? "";
  };
}

function typeObjectFor(store: IfcDataStore, expressId: number): TypeObjectView | null {
  const typeId = store.relationships?.getRelated(expressId, RelationshipType.DefinesByType, "inverse")[0];
  if (typeId === undefined) return null;
  const entity = store.getEntity(typeId);
  if (!entity) return null;
  const globalId = extractEntityAttributesOnDemand(store, typeId).globalId;
  const attributes: TypeObjectView["attributes"] = [
    ...(globalId ? [{ name: "GlobalId", value: globalId }] : []),
    ...extractAllEntityAttributes(store, typeId).filter(
      (attribute) => attribute.value !== "" && attribute.name !== "GlobalId",
    ),
  ];
  return { expressId: typeId, type: normalizeIfcTypeName(entity.type), attributes };
}

/**
 * The base `IfcMaterial`(s) an element is made of, resolved past any layer
 * set / profile set / constituent set / list wrapper — `getElementInfo`
 * used to list bare material names, which was enough to display but gave
 * `getMaterialInfo` nothing to open. `resolveAllMaterialDefIds` covers every
 * association an element can legally carry (not just the primary one), and
 * `collectMaterialLeaves` unwraps each down to real `IfcMaterial` entities;
 * deduped by express id, since e.g. two layers of the same concrete resolve
 * to the same material and must not appear twice.
 */
function materialRefsFor(store: IfcDataStore, expressId: number): MaterialRef[] {
  const seen = new Map<number, MaterialRef>();
  for (const defId of resolveAllMaterialDefIds(store, expressId)) {
    for (const leaf of collectMaterialLeaves(store, defId)) {
      const name = leaf.name?.trim();
      if (!name || seen.has(leaf.id)) continue;
      seen.set(leaf.id, { expressId: leaf.id, name, category: leaf.category });
    }
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// Attribute helpers
// ---------------------------------------------------------------------------

/**
 * Positional index of a named attribute for an IFC class, resolved across the
 * bundled schema union so IFC4X3 infrastructure classes work too. Returns -1
 * when the class does not declare the attribute.
 */
function attributeIndex(type: string, attribute: string): number {
  return getAttributeNamesAcrossSchemas(normalizeIfcTypeName(type)).indexOf(
    attribute,
  );
}

/**
 * `entityIndex.byType` is keyed by the raw STEP token (`IFCWALL`), while the
 * app speaks canonical EXPRESS PascalCase (`IfcWall`). Callers may pass either,
 * so canonicalize first — that resolves aliases and IFC4X3 classes — then
 * upper-case to hit the index.
 */
function typeKey(type: string): string {
  return normalizeIfcTypeName(type).toUpperCase();
}

/** Unwrap the STEP value shapes into a plain number, or null. */
function toNumber(value: IfcAttributeValue | undefined): number | null {
  if (typeof value === "number") return value;
  if (value && typeof value === "object") {
    if ("real" in value) return value.real;
    if ("typed" in value && typeof value.typed.value === "number") {
      return value.typed.value;
    }
  }
  return null;
}

/**
 * IFC stores latitude and longitude as `IfcCompoundPlaneAngleMeasure`: a list of
 * [degrees, minutes, seconds] plus an optional millionths-of-a-second element.
 * All components carry the sign of the whole angle, so a naive sum of absolute
 * values would put southern-hemisphere sites in the wrong place.
 */
function compoundAngleToDegrees(
  value: IfcAttributeValue | undefined,
): number | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts = value.map(toNumber);
  if (parts.length < 3 || parts.some((p) => p === null)) return undefined;

  const [degrees, minutes, seconds, millionths = 0] = parts as number[];
  const magnitude =
    Math.abs(degrees) +
    Math.abs(minutes) / 60 +
    Math.abs(seconds) / 3600 +
    Math.abs(millionths) / 3_600_000_000;

  // The sign lives on the first non-zero component.
  const sign =
    [degrees, minutes, seconds, millionths].find((p) => p !== 0) ?? 0;
  return sign < 0 ? -magnitude : magnitude;
}

/** `IfcSite.RefLatitude` / `RefLongitude` / `RefElevation`, if there is a site. */
function readSiteLocation(store: IfcDataStore): SiteLocationView | undefined {
  const siteIds = store.entityIndex.byType.get(typeKey("IfcSite"));
  if (!siteIds?.length) return undefined;

  const site = store.getEntity(siteIds[0]);
  if (!site) return undefined;

  const latIndex = attributeIndex(site.type, "RefLatitude");
  const lonIndex = attributeIndex(site.type, "RefLongitude");
  const elevIndex = attributeIndex(site.type, "RefElevation");

  const location: SiteLocationView = {
    latitude:
      latIndex >= 0 ? compoundAngleToDegrees(site.attributes[latIndex]) : undefined,
    longitude:
      lonIndex >= 0 ? compoundAngleToDegrees(site.attributes[lonIndex]) : undefined,
    elevation:
      elevIndex >= 0 ? (toNumber(site.attributes[elevIndex]) ?? undefined) : undefined,
  };

  const hasAny =
    location.latitude !== undefined ||
    location.longitude !== undefined ||
    location.elevation !== undefined;
  return hasAny ? location : undefined;
}

/**
 * `IfcGeometricRepresentationContext` for the `Model` context.
 *
 * `TrueNorth` is an `IfcDirection` of two or three ratios, *not* an angle: it
 * points at true north expressed in the model's own axes. The bearing is
 * therefore measured from the model's +Y (project north), clockwise, which is
 * `atan2(x, y)` rather than the usual `atan2(y, x)`.
 */
function readRepresentationContext(
  store: IfcDataStore,
): RepresentationContextView | undefined {
  const ids = store.entityIndex.byType.get(
    typeKey("IfcGeometricRepresentationContext"),
  );
  if (!ids?.length) return undefined;

  // A file can declare several contexts (Model, Plan, …); georeferencing hangs
  // off the Model one, which is also what IfcMapConversion.SourceCRS points at.
  let chosen = store.getEntity(ids[0]);
  for (const id of ids) {
    const candidate = store.getEntity(id);
    if (!candidate) continue;
    const typeIndex = attributeIndex(candidate.type, "ContextType");
    const contextType = candidate.attributes[typeIndex];
    if (typeof contextType === "string" && /model/i.test(contextType)) {
      chosen = candidate;
      break;
    }
  }
  if (!chosen) return undefined;

  const view: RepresentationContextView = { expressId: chosen.expressId };

  const precisionIndex = attributeIndex(chosen.type, "Precision");
  if (precisionIndex >= 0) {
    view.precision = toNumber(chosen.attributes[precisionIndex]) ?? undefined;
  }

  const wcsIndex = attributeIndex(chosen.type, "WorldCoordinateSystem");
  const wcs = readPlacementLocation(store, chosen.attributes[wcsIndex]);
  if (wcs) view.worldCoordinateSystem = wcs;

  const trueNorthIndex = attributeIndex(chosen.type, "TrueNorth");
  const direction = readDirectionRatios(store, chosen.attributes[trueNorthIndex]);
  if (direction && direction.length >= 2) {
    const [x, y] = direction;
    view.trueNorth = [x, y];
    // Bearing from the model's +Y, clockwise — the convention IFC uses.
    view.trueNorthDegrees = normalizeDegrees((Math.atan2(x, y) * 180) / Math.PI);
  }

  return view;
}

/** Resolve `#id` → `IfcAxis2Placement3D.Location` → its coordinates. */
function readPlacementLocation(
  store: IfcDataStore,
  reference: IfcAttributeValue | undefined,
): Vec3 | undefined {
  const placement = resolveReference(store, reference);
  if (!placement) return undefined;

  const locationIndex = attributeIndex(placement.type, "Location");
  const point = resolveReference(store, placement.attributes[locationIndex]);
  if (!point) return undefined;

  const coordsIndex = attributeIndex(point.type, "Coordinates");
  const coordinates = point.attributes[coordsIndex];
  if (!Array.isArray(coordinates)) return undefined;

  const values = coordinates.map(toNumber);
  if (values.length < 2 || values.slice(0, 2).some((v) => v === null)) {
    return undefined;
  }
  return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0] as Vec3;
}

/** Resolve `#id` → `IfcDirection.DirectionRatios`. */
function readDirectionRatios(
  store: IfcDataStore,
  reference: IfcAttributeValue | undefined,
): number[] | undefined {
  const direction = resolveReference(store, reference);
  if (!direction) return undefined;

  const ratiosIndex = attributeIndex(direction.type, "DirectionRatios");
  const ratios = direction.attributes[ratiosIndex];
  if (!Array.isArray(ratios)) return undefined;

  const values = ratios.map(toNumber);
  return values.some((v) => v === null) ? undefined : (values as number[]);
}

/**
 * Resolve a STEP entity reference.
 *
 * The columnar parser hands references back as **plain numbers** (`13`), not as
 * the `"#13"` text they appear as in the file. Both are accepted because the
 * string form is what the STEP writer and the mutation overlay produce, and a
 * reader that handles only one silently returns nothing for the other — which
 * looks like "the file has no TrueNorth" rather than like a bug.
 *
 * Only called in attribute slots that are declared as references, so treating a
 * bare number as an express id is unambiguous here.
 */
function resolveReference(
  store: IfcDataStore,
  reference: IfcAttributeValue | undefined,
) {
  if (typeof reference === "number") return store.getEntity(reference);
  if (typeof reference !== "string") return null;

  const match = /^#(\d+)$/.exec(reference.trim());
  if (!match) return null;
  return store.getEntity(Number(match[1]));
}

function normalizeDegrees(degrees: number): number {
  const wrapped = degrees % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/** The engine speaks `{x, y, z}`; the adapter speaks tuples, which are cheaper
 *  to transfer across the worker boundary and are what three.js wants. */
function toVec3(v: IfcLiteVec3): Vec3 {
  return [v.x, v.y, v.z];
}

/**
 * Resolve every origin shift applied by the geometry pipeline into the one
 * render-frame translation used by the rest of the application.
 *
 * The WASM pre-pass subtracts its RTC offset while coordinates are still IFC
 * Z-up. `CoordinateHandler.originShift`, when present, is a later shift of the
 * already Y-up render meshes. Older code kept only the latter, which is
 * normally zero on the WASM path and therefore lost the large E/N offset that
 * Cesium and federation need to put the model back on the map.
 */
export function resolveRenderOriginShift(info: {
  originShift: IfcLiteVec3;
  wasmRtcOffset?: IfcLiteVec3;
}): Vec3 {
  const renderShift = toVec3(info.originShift);
  const rtc = info.wasmRtcOffset;
  if (!rtc) return renderShift;

  // IFC (x, y, z) -> render (x, z, -y).
  return [
    renderShift[0] + rtc.x,
    renderShift[1] + rtc.z,
    renderShift[2] - rtc.y,
  ];
}

/**
 * The model's `IfcAnnotation` curves and text (`lib/ifc/annotations.ts`), in
 * the frame the mesh pass just used. The symbolic pass would otherwise detect
 * its own frame from the whole file, which need not be the meshes'.
 *
 * Decoration on a model that rendered: a file the pass cannot read loses its
 * annotations, with a warning, never its geometry.
 */
function readAnnotations(
  processor: GeometryProcessor,
  bytes: Uint8Array,
  info: { originShift: IfcLiteVec3; wasmRtcOffset?: IfcLiteVec3; wasmRtcFrame?: RtcFrame },
): AnnotationGeometry {
  const rtc = info.wasmRtcOffset;
  const frame: RtcFrame = info.wasmRtcFrame
    ?? (rtc ? { ...rtc, needsShift: true } : { x: 0, y: 0, z: 0, needsShift: false });
  try {
    const collection = processor.parseSymbolicRepresentations(bytes, frame);
    if (!collection) return emptyAnnotations();
    try {
      return collectAnnotations(collection, toVec3(info.originShift));
    } finally {
      collection.free();
    }
  } catch (error) {
    console.warn("[ifc] annotations could not be read:", error);
    return emptyAnnotations();
  }
}

/**
 * The model's `IfcGrid` axes and tags (`lib/ifc/grids.ts`), in the frame the
 * mesh pass just used: IFC world metres → render `(x, z, −y)`, less the
 * engine's RTC offset and then the render-frame shift, as the meshes were.
 *
 * Decoration, as annotations are: a grid that cannot be read is left out,
 * with a warning, and the model still loads.
 */
function readGrids(
  store: IfcDataStore,
  info: { originShift: IfcLiteVec3; wasmRtcOffset?: IfcLiteVec3; lengthUnitScale?: number },
): GridGeometry {
  const rtc = info.wasmRtcOffset ?? { x: 0, y: 0, z: 0 };
  const shift = info.originShift;
  try {
    return collectGrids(
      {
        entity(reference) {
          const entity = resolveReference(store, reference as IfcAttributeValue | undefined);
          if (!entity) return null;
          return {
            type: entity.type,
            attr: (name) => {
              const index = attributeIndex(entity.type, name);
              return index >= 0 ? entity.attributes[index] : undefined;
            },
          };
        },
        idsOf: (type) => [...(store.entityIndex.byType.get(typeKey(type)) ?? [])],
      },
      {
        unitScale: info.lengthUnitScale ?? store.lengthUnitScale ?? 1,
        toRender: ([x, y, z]) => [
          x - rtc.x - shift.x,
          z - rtc.z - shift.y,
          -(y - rtc.y) - shift.z,
        ],
      },
    );
  } catch (error) {
    console.warn("[ifc] grids could not be read:", error);
    return emptyGrids();
  }
}

function toAabb(box: IfcLiteAabb): Aabb {
  return { min: toVec3(box.min), max: toVec3(box.max) };
}

function toSpatialNodeView(node: SpatialNode): SpatialNodeView {
  return {
    expressId: node.expressId,
    // `type` is an enum ordinal in the engine's tree; the adapter speaks names.
    type: IfcTypeEnum[node.type] ?? String(node.type),
    name: node.longName ? `${node.name} — ${node.longName}` : node.name,
    elevation: node.elevation,
    children: node.children.map(toSpatialNodeView),
    elementIds: node.elements,
  };
}

/**
 * The spatial tree with each node's `elementParts`: the decomposition of the
 * elements it contains, as ifclite.com's tree shows it (a curtain wall opens
 * onto its plates and members). Walked as `placedProducts` walks parts —
 * `Aggregates` also records `IfcRelNests`, spatial elements are structure and
 * never parts, and a malformed file's cycle is cut where it closes.
 *
 * With them, `elementVoids`: the openings and earthworks cuts made in those
 * elements and parts. IFC contains a void nowhere, so its host is the only
 * place the tree can list it.
 */
function withElementParts(root: SpatialNodeView, store: IfcDataStore): SpatialNodeView {
  const graph = store.relationships;
  if (!graph) return root;

  const spatial = new Set<number>();
  const collect = (node: SpatialNodeView) => {
    spatial.add(node.expressId);
    node.children.forEach(collect);
  };
  collect(root);

  const annotate = (node: SpatialNodeView): SpatialNodeView => {
    const parts: Record<number, number[]> = {};
    const voids: Record<number, number[]> = {};
    const seen = new Set<number>();
    const queue = [...node.elementIds];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const cuts = graph
        .getRelated(id, RelationshipType.VoidsElement, "forward")
        .filter((cut) => cut !== id);
      if (cuts.length > 0) voids[id] = cuts;
      const direct = graph
        .getRelated(id, RelationshipType.Aggregates, "forward")
        .filter((part) => !spatial.has(part) && part !== id);
      if (direct.length === 0) continue;
      parts[id] = direct;
      for (const part of direct) if (!seen.has(part)) queue.push(part);
    }
    const children = node.children.map(annotate);
    return {
      ...node,
      children,
      ...(Object.keys(parts).length > 0 ? { elementParts: parts } : {}),
      ...(Object.keys(voids).length > 0 ? { elementVoids: voids } : {}),
    };
  };
  return annotate(root);
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------


type EngineRequirementResult = Awaited<
  ReturnType<typeof validateIDS>
>["specificationResults"][number]["entityResults"][number]["requirementResults"][number];

/**
 * A missing property set, said with the engine's translation service, which
 * names the sets the element does have ("… not found. Available: …"), so a
 * near miss shows. The validator's own sentence leaves that list out.
 *
 * Up to @ifc-lite/ids 3.4.0 the engine also put the word `"propertySet"` in
 * `field`, where the set's name belongs (it is in `expected`), and the user
 * read `Property set "propertySet" not found`; 3.4.4 fixed that, and an
 * older answer is still repaired. (Fixed here, not in the package: patching an
 * MPL file means publishing it — AGENTS.md §8d.)
 */
export function namePropertySet(
  requirement: EngineRequirementResult,
  describe: { describeFailure: (result: EngineRequirementResult) => string },
): EngineRequirementResult {
  const failure = requirement.failure;
  if (failure?.type !== "PSET_MISSING") return requirement;
  const repaired = failure.field === "propertySet" && failure.expected
    ? { ...requirement, failure: { ...failure, field: failure.expected } }
    : requirement;
  return { ...repaired, failureReason: describe.describeFailure(repaired) };
}

export const ifcLiteAdapter: IfcEngineAdapter = {
  engineId: "ifc-lite",

  async loadModel(
    input: LoadModelInput,
    options: LoadModelOptions = {},
  ): Promise<ModelSummary> {
    const parser = new IfcParser();
    const startedAt = performance.now();

    const store = await parser.parseColumnar(input.bytes, {
      onProgress: options.onProgress,
      onSpatialReady: options.onSpatialReady
        ? () => options.onSpatialReady?.()
        : undefined,
    });

    if (options.signal?.aborted) {
      throw new DOMException("Model load aborted", "AbortError");
    }

    const view = new MutablePropertyView(store.properties ?? null, input.name);
    const editor = new StoreEditor(store, view);

    const summary: ModelSummary = {
      id: mint(input.name),
      name: input.name,
      schema: store.schemaVersion as IfcSchemaVersion,
      schemaToken: store.sourceHeader?.schemaIdentifiers?.[0],
      entityCount: store.entityCount,
      byteLength: input.bytes.byteLength,
      parseTimeMs: Math.round(performance.now() - startedAt),
      lengthUnitScale: store.lengthUnitScale ?? 1,
      header: toFileHeader(store.sourceHeader),
    };

    models.set(summary.id, { summary, store, view, editor, georefPatch: null });
    return summary;
  },

  async unloadModel(modelId: ModelId): Promise<void> {
    models.delete(modelId);
  },

  async getEntities(
    modelId: ModelId,
    query: EntityQuery = {},
  ): Promise<EntitySummary[]> {
    const { store } = must(modelId);

    let ids: number[];
    if (query.expressIds) {
      // Caller already knows which entities it wants — keep its order rather
      // than the ascending sort below, which exists for the "by type" and
      // "everything" cases where there is no caller-supplied order to keep.
      ids = query.expressIds;
    } else if (query.types?.length) {
      ids = [];
      for (const type of query.types) {
        const byType = store.entityIndex.byType.get(typeKey(type));
        if (byType) appendAll(ids, byType);
      }
      ids.sort((a, b) => a - b);
    } else {
      ids = [];
      for (const typeIds of store.entityIndex.byType.values()) {
        appendAll(ids, typeIds);
      }
      ids.sort((a, b) => a - b);
    }

    const offset = query.offset ?? 0;
    const page = query.limit === undefined ? ids.slice(offset) : ids.slice(offset, offset + query.limit);

    return page.map((expressId) => {
      const entity = store.getEntity(expressId);
      const attributes = extractEntityAttributesOnDemand(store, expressId);
      return {
        expressId,
        type: entity ? normalizeIfcTypeName(entity.type) : "",
        globalId: attributes.globalId,
        name: attributes.name,
        description: attributes.description,
        objectType: attributes.objectType,
        tag: attributes.tag,
      };
    });
  },

  async getEntity(
    modelId: ModelId,
    expressId: number,
  ): Promise<EntitySummary | null> {
    const { store } = must(modelId);
    const entity = store.getEntity(expressId);
    if (!entity) return null;

    const attributes = extractEntityAttributesOnDemand(store, expressId);
    return {
      expressId,
      type: normalizeIfcTypeName(entity.type),
      globalId: attributes.globalId,
      name: attributes.name,
      description: attributes.description,
      objectType: attributes.objectType,
      tag: attributes.tag,
    };
  },

  async getEntityTypes(
    modelId: ModelId,
  ): Promise<Array<{ type: string; count: number }>> {
    const { store } = must(modelId);
    const out: Array<{ type: string; count: number }> = [];
    for (const [type, ids] of store.entityIndex.byType) {
      out.push({ type: normalizeIfcTypeName(type), count: ids.length });
    }
    out.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
    return out;
  },

  async getVocabulary(
    modelId: ModelId,
    options: VocabularyOptions = {},
  ): Promise<ModelVocabulary> {
    const { store } = must(modelId);
    const sampleSize = options.sampleSize ?? 2_000;

    const entityTypes: Array<{ type: string; count: number }> = [];
    for (const [type, ids] of store.entityIndex.byType) {
      entityTypes.push({ type: normalizeIfcTypeName(type), count: ids.length });
    }
    entityTypes.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));

    // Property sets and materials are per-entity, so they need a walk. Sample
    // rather than exhaust: the set of *names* converges long before the set of
    // entities does, and this runs while someone is typing.
    const candidates: number[] = [];
    for (const [type, ids] of store.entityIndex.byType) {
      // Only real occurrences carry psets worth listing; geometry and
      // relationship entities never do.
      if (!/^IFC(REL|CARTESIAN|DIRECTION|AXIS|POLYLINE|EXTRUDED|SHAPE|PRODUCTDEF|GEOMETRIC|OWNER|PERSON|ORGANIZATION|APPLICATION|SIUNIT|UNITASSIGNMENT|PROPERTY|QUANTITY)/.test(type)) {
        appendAll(candidates, ids);
      }
    }
    candidates.sort((a, b) => a - b);

    const stride = Math.max(1, Math.ceil(candidates.length / sampleSize));
    const propertySets = new Map<string, Set<string>>();
    const quantitySets = new Map<string, Set<string>>();
    const materials = new Set<string>();
    const predefinedTypes = new Set<string>();
    const readPredefinedType = predefinedTypeReader(store);
    const objectTypes = new Set<string>();
    // Keyed by system, because a code only means anything inside one: a model
    // may carry Uniclass and OmniClass at once, and offering their codes in one
    // list would suggest a combination that matches nothing.
    const classificationCodes = new Map<string, Set<string>>();

    for (let i = 0; i < candidates.length; i += stride) {
      const expressId = candidates[i];

      for (const set of extractPropertiesOnDemand(store, expressId)) {
        const properties = propertySets.get(set.name) ?? new Set<string>();
        for (const property of set.properties) properties.add(property.name);
        propertySets.set(set.name, properties);
      }

      const type = extractTypePropertiesOnDemand(store, expressId);
      for (const set of type?.properties ?? []) {
        const properties = propertySets.get(set.name) ?? new Set<string>();
        for (const property of set.properties) properties.add(property.name);
        propertySets.set(set.name, properties);
      }

      for (const set of extractQuantitiesOnDemand(store, expressId)) {
        const quantities = quantitySets.get(set.name) ?? new Set<string>();
        for (const quantity of set.quantities) quantities.add(quantity.name);
        quantitySets.set(set.name, quantities);
      }

      const attributes = extractEntityAttributesOnDemand(store, expressId);
      if (attributes.objectType?.trim()) objectTypes.add(attributes.objectType.trim());
      const predefinedType = readPredefinedType(expressId);
      if (predefinedType) predefinedTypes.add(predefinedType);

      for (const material of extractAllMaterialsOnDemand(store, expressId)) {
        if (material.name) materials.add(material.name);
      }

      for (const entry of extractClassificationsOnDemand(store, expressId)) {
        const code = entry.identification?.trim();
        if (!code) continue;
        const system = entry.system?.trim() ?? "";
        const codes = classificationCodes.get(system) ?? new Set<string>();
        codes.add(code);
        classificationCodes.set(system, codes);
      }
    }

    return {
      entityTypes,
      propertySets: [...propertySets.entries()]
        .map(([name, properties]) => ({
          name,
          properties: [...properties].sort(),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      quantitySets: [...quantitySets.entries()]
        .map(([name, quantities]) => ({
          name,
          quantities: [...quantities].sort(),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      predefinedTypes: [...predefinedTypes].sort(),
      objectTypes: [...objectTypes].sort(),
      // Parser 9 returns sorted names plus a resolution status. Our stores
      // always retain local source bytes, so the names can be resolved here.
      classificationSystems: extractClassificationSystemsOnDemand(store).names,
      classificationCodes: [...classificationCodes.entries()]
        .map(([system, codes]) => ({ system, codes: [...codes].sort() }))
        .sort((a, b) => a.system.localeCompare(b.system)),
      materials: [...materials].sort(),
    };
  },

  async getElementInfo(
    modelId: ModelId,
    expressId: number,
  ): Promise<ElementInfo> {
    const model = must(modelId);
    const { store } = model;
    const units = projectUnitsFor(model);

    const attributes = extractEntityAttributesOnDemand(store, expressId);
    const entity = store.getEntity(expressId);

    const toView = (
      sets: Array<{
        name: string;
        properties: Array<{
          name: string;
          value: unknown;
          values?: string[];
          dataType?: string;
          unit?: string;
        }>;
      }>,
    ): PropertySetView[] =>
      sets.map((set) => ({
        name: set.name,
        properties: set.properties.map((property) => ({
          name: property.name,
          value: (property.value ?? null) as PropertyValue,
          ...(property.values?.length ? { values: property.values } : {}),
          dataType: property.dataType,
          unit: property.unit,
        })),
      }));

    // Type properties come back as one object with nested sets, or null when
    // the occurrence has no `IfcRelDefinesByType`.
    const type = extractTypePropertiesOnDemand(store, expressId);
    const typeObject = typeObjectFor(store, expressId);
    const ownAttributes = extractAllEntityAttributes(store, expressId);

    return {
      attributes: entity
        ? {
            expressId,
            type: normalizeIfcTypeName(entity.type),
            globalId: attributes.globalId,
            name: attributes.name,
            description: attributes.description,
            objectType: attributes.objectType,
            tag: attributes.tag,
          }
        : null,

      propertySets: extractPropertiesOnDemand(store, expressId).map((set) => ({
        name: set.name,
        properties: set.properties.map((property) => ({
          name: property.name,
          value: property.value as PropertyValue,
          ...(property.values?.length ? { values: property.values } : {}),
          dataType: property.dataType,
          unit: unitFor(units, property.dataType),
        })),
      })),

      quantities: toView(
        extractQuantitiesOnDemand(store, expressId).map((set) => ({
          name: set.name,
          properties: set.quantities.map((quantity) => {
            const measureType = QUANTITY_KIND_MEASURE[quantity.type];
            return {
              name: quantity.name,
              value: quantity.value,
              dataType: measureType,
              unit: unitFor(units, measureType),
            };
          }),
        })),
      ),

      typeProperties: type
        ? toView(
            type.properties.map((set) => ({
              name: set.name,
              properties: set.properties.map((property) => ({
                name: property.name,
                value: property.value,
                values: property.values,
                dataType: property.dataType,
                unit: unitFor(units, property.dataType),
              })),
            })),
          )
        : [],

      typeObject,

      predefinedType: effectivePredefinedType(ownAttributes, typeObject),

      typeDrivenAttributes: entity
        ? effectiveTypeDrivenAttributes(normalizeIfcTypeName(entity.type), ownAttributes, typeObject)
        : [],

      materials: materialRefsFor(store, expressId),

      classifications: extractClassificationsOnDemand(store, expressId).map(
        (entry) => ({
          system: entry.system ?? "",
          code: entry.identification ?? "",
          name: entry.name ?? "",
        }),
      ),
    };
  },

  async getSurfaceMaterials(modelId: ModelId): Promise<SurfaceMaterialEntry[]> {
    const { store } = must(modelId);
    const placed = placedProducts(store);
    const entries: SurfaceMaterialEntry[] = [];
    for (const [type, ids] of store.entityIndex.byType) {
      for (const expressId of ids) {
        if (placed.size > 0 && !placed.has(expressId)) continue;
        const materials = materialRefsFor(store, expressId).map(({ name, category }) => (category ? { name, category } : { name }));
        if (materials.length) entries.push({ expressId, type: normalizeIfcTypeName(type), materials });
      }
    }
    return entries;
  },

  async getMaterialInfo(
    modelId: ModelId,
    materialExpressId: number,
  ): Promise<MaterialDetailView> {
    const model = must(modelId);
    const { store } = model;
    const units = projectUnitsFor(model);

    const { name, type } = getMaterialDisplay(store, materialExpressId);
    // `getMaterialDisplay` hands back the raw STEP keyword ("IFCMATERIAL"),
    // not the PascalCase form the panel shows everywhere else ("IfcWall").
    const normalizedType = normalizeIfcTypeName(type);

    // `IfcMaterial` is not an `IfcRoot` subtype — no GlobalId, and Name sits
    // at a different attribute index — so `extractEntityAttributesOnDemand`
    // (built for the IfcRoot layout) would read the wrong fields. This reads
    // by attribute *name* off the material's own schema entry instead.
    const attributes = extractAllEntityAttributes(store, materialExpressId);
    const attributeValue = (attributeName: string) =>
      attributes
        .find((attribute) => attribute.name.toLowerCase() === attributeName)
        ?.value?.toString()
        .trim() || undefined;

    // One group per material a set definition wraps; a leaf `IfcMaterial`
    // (what `MaterialRef.expressId` always names) yields exactly one, its own.
    const propertySets = extractMaterialPropertiesForMaterialId(
      store,
      materialExpressId,
    ).flatMap((group) =>
      group.psets.map((pset) => ({
        name: pset.name,
        properties: pset.properties.map((property) => ({
          name: property.name,
          value: property.value as PropertyValue,
          ...(property.values?.length ? { values: property.values } : {}),
          dataType: property.dataType,
          unit: unitFor(units, property.dataType),
        })),
      })),
    );

    return {
      expressId: materialExpressId,
      name,
      type: normalizedType,
      description: attributeValue("description"),
      category: attributeValue("category"),
      propertySets,
    };
  },

  async getFilterFacets(modelId: ModelId): Promise<FilterFacets> {
    const { store } = must(modelId);

    /*
      A full walk, unlike `getVocabulary`'s sample.

      The vocabulary only needs the set of *names*, which converges after a few
      hundred entities. A filter needs membership: hiding "everything made of
      concrete" has to know about every concrete element, and a sampled answer
      would leave some on screen after the user asked for them to go — a wrong
      answer that looks like a rendering bug.
    */
    /*
      Which entities are worth filtering by.

      The first attempt was a blocklist of prefixes — IFCREL, IFCCARTESIAN and
      so on — and it let `IfcLocalPlacement` and `IfcRectangleProfileDef` into
      the class list, because a blocklist only excludes what someone thought to
      name. The principled definition is the one the model already states:
      **things placed in the spatial hierarchy**. That is what "filter this
      building" means, and it needs no maintenance as schemas grow.

      Falls back to every entity when a file has no spatial hierarchy at all,
      because a filter over nothing is worse than a filter over too much.
    */
    const placed = placedProducts(store);

    const isOccurrence = (expressId: number) =>
      placed.size === 0 || placed.has(expressId);

    const classes = new Map<string, number[]>();
    const types = new Map<string, number[]>();
    const materials = new Map<string, number[]>();
    const groups = new Map<string, number[]>();

    const occurrences: number[] = [];
    for (const [type, ids] of store.entityIndex.byType) {
      const kept = ids.filter((id) => isOccurrence(id));
      if (kept.length === 0) continue;
      classes.set(normalizeIfcTypeName(type), kept);
      appendAll(occurrences, kept);
    }

    for (const expressId of occurrences) {
      // The occurrence's own type name. `ObjectType` is where IFC puts it when
      // there is no `IfcRelDefinesByType`, and it is what most authoring tools
      // write, so it is the one field that is populated across exporters.
      const attributes = extractEntityAttributesOnDemand(store, expressId);
      const objectType = attributes.objectType?.trim();
      if (objectType) {
        const bucket = types.get(objectType) ?? [];
        bucket.push(expressId);
        types.set(objectType, bucket);
      }

      for (const material of extractAllMaterialsOnDemand(store, expressId)) {
        const name = material.name?.trim();
        if (!name) continue;
        const bucket = materials.get(name) ?? [];
        // A layered wall reports the same material once per layer.
        if (bucket.at(-1) !== expressId) bucket.push(expressId);
        materials.set(name, bucket);
      }
    }

    // Groups are the other way round: the membership lives on the group, not
    // on the element, so these are read per group rather than per occurrence.
    for (const [type, ids] of store.entityIndex.byType) {
      if (!/^IFC(GROUP|ZONE|SYSTEM|BUILDINGSYSTEM|DISTRIBUTIONSYSTEM)$/.test(type)) {
        continue;
      }
      for (const groupId of ids) {
        const attributes = extractEntityAttributesOnDemand(store, groupId);
        const label =
          attributes.name?.trim() ||
          `${normalizeIfcTypeName(type)} #${groupId}`;
        const members = extractGroupMembersOnDemand(store, groupId)
          .map((member) => member.id)
          .filter((id): id is number => typeof id === "number");
        if (members.length === 0) continue;

        const bucket = groups.get(label) ?? [];
        appendAll(bucket, members);
        groups.set(label, bucket);
      }
    }

    const toFacet = (source: Map<string, number[]>) =>
      [...source.entries()]
        .map(([value, expressIds]) => ({ value, expressIds }))
        .sort(
          (a, b) =>
            b.expressIds.length - a.expressIds.length ||
            a.value.localeCompare(b.value),
        );

    return {
      classes: toFacet(classes),
      types: toFacet(types),
      materials: toFacet(materials),
      groups: toFacet(groups),
    };
  },

  async groupElementsByValue(
    modelId: ModelId,
    source: ElementGroupSource,
  ): Promise<FilterFacetValue[]> {
    const { store } = must(modelId);

    // Four of these are the filter panel's own facets; one walk serves both.
    if (source.kind === "class" || source.kind === "objectType" || source.kind === "material" || source.kind === "group") {
      const facets = await ifcLiteAdapter.getFilterFacets(modelId);
      return source.kind === "class"
        ? facets.classes
        : source.kind === "objectType"
          ? facets.types
          : source.kind === "material"
            ? facets.materials
            : facets.groups;
    }

    const buckets = new Map<string, number[]>();
    const add = (value: string, expressId: number) => {
      const bucket = buckets.get(value) ?? [];
      if (bucket.at(-1) !== expressId) bucket.push(expressId);
      buckets.set(value, bucket);
    };
    const tree = store.spatialHierarchy ? toSpatialNodeView(store.spatialHierarchy.project) : null;

    if (source.kind === "storey") {
      // Everything beneath a storey, spaces and their contents included — how a
      // floor is read — under the storey's own name.
      const collect = (node: SpatialNodeView, into: number[]) => {
        if (node.type === "IfcSpace") into.push(node.expressId);
        appendAll(into, node.elementIds);
        for (const child of node.children) collect(child, into);
      };
      const walk = (node: SpatialNodeView) => {
        if (node.type === "IfcBuildingStorey") {
          const members: number[] = [];
          collect(node, members);
          for (const id of members) add(node.name || `IfcBuildingStorey #${node.expressId}`, id);
          return;
        }
        for (const child of node.children) walk(child);
      };
      if (tree) walk(tree);
    } else {
      // Per placed occurrence, as the filter facets are.
      const placed = placedProducts(store);
      const occurrences: number[] = [];
      for (const ids of store.entityIndex.byType.values()) {
        for (const id of ids) if (placed.size === 0 || placed.has(id)) occurrences.push(id);
      }

      const wantedSystem = source.kind === "classification" ? source.system?.trim() : undefined;
      const systemMatcher = wantedSystem ? compileTextMatcher(wantedSystem) : null;
      const readPredefinedType = predefinedTypeReader(store);

      for (const expressId of occurrences) {
        if (source.kind === "predefinedType") {
          const value = readPredefinedType(expressId);
          if (value) add(value, expressId);
        } else if (source.kind === "classification") {
          for (const entry of extractClassificationsOnDemand(store, expressId)) {
            if (entry.unresolved) continue;
            if (systemMatcher && !systemMatcher.test(entry.system ?? "")) continue;
            const code = entry.identification?.trim();
            const name = entry.name?.trim();
            const label = code && name ? `${code} · ${name}` : code || name;
            if (label) add(label, expressId);
          }
        } else if (source.kind === "property") {
          const toView = (
            sets: Array<{ name: string; properties: Array<{ name: string; value: unknown }> }>,
          ): PropertySetView[] =>
            sets.map((set) => ({
              name: set.name,
              properties: set.properties.map((property) => ({
                name: property.name,
                value: (property.value ?? null) as PropertyValue,
              })),
            }));
          const value = findSetValue(
            [
              ...toView(extractPropertiesOnDemand(store, expressId)),
              ...toView(extractTypePropertiesOnDemand(store, expressId)?.properties ?? []),
            ],
            source.setName,
            source.propertyName,
          );
          if (value === undefined || value === null || value === "") continue;
          add(typeof value === "boolean" ? (value ? "TRUE" : "FALSE") : String(value).trim(), expressId);
        }
      }
    }

    return [...buckets.entries()]
      .map(([value, expressIds]) => ({ value, expressIds }))
      .sort((a, b) => b.expressIds.length - a.expressIds.length || a.value.localeCompare(b.value));
  },

  async selectElements(
    modelId: ModelId,
    filter: ElementFilter,
  ): Promise<ElementMatch[]> {
    const { store } = must(modelId);
    if (isEmptyElementFilter(filter)) return [];
    const compiled = compileElementFilter(filter);

    // Product occurrences only (`placedProducts`), alignments included.
    const placed = placedProducts(store);

    const needsPredefinedType = compiled.predefinedTypes.length > 0;
    const readPredefinedType = predefinedTypeReader(store);
    const needsMaterials =
      compiled.materials.length > 0 || compiled.materialCategories.length > 0;

    const matches: ElementMatch[] = [];
    for (const [rawType, ids] of store.entityIndex.byType) {
      const type = normalizeIfcTypeName(rawType);
      // The class is the cheapest test, so it goes first and spares every
      // other lookup for a type that cannot match.
      if (!matchesClass(compiled, type)) continue;

      for (const expressId of ids) {
        if (placed.size > 0 && !placed.has(expressId)) continue;
        const entity = store.getEntity(expressId);
        if (!entity) continue;
        const attributes = extractEntityAttributesOnDemand(store, expressId);

        const predefinedType = needsPredefinedType ? readPredefinedType(expressId) : "";

        const materials = needsMaterials
          ? flattenMaterials(extractAllMaterialsOnDemand(store, expressId))
          : [];

        const ok = matchesElementFilter(compiled, {
          type,
          name: attributes.name?.trim() ?? "",
          predefinedType,
          objectType: attributes.objectType?.trim() ?? "",
          materials,
          properties: () => {
            const toView = (
              sets: Array<{ name: string; properties: Array<{ name: string; value: unknown }> }>,
            ): PropertySetView[] =>
              sets.map((set) => ({
                name: set.name,
                properties: set.properties.map((property) => ({
                  name: property.name,
                  value: (property.value ?? null) as PropertyValue,
                })),
              }));
            const inherited = extractTypePropertiesOnDemand(store, expressId);
            return [
              ...toView(extractPropertiesOnDemand(store, expressId)),
              ...toView(inherited?.properties ?? []),
            ];
          },
          classifications: () => extractClassificationsOnDemand(store, expressId),
        });
        if (!ok) continue;

        matches.push({
          expressId,
          type,
          globalId: attributes.globalId ?? "",
          name: attributes.name?.trim() ?? "",
        });
      }
    }
    matches.sort((a, b) => a.expressId - b.expressId);
    return matches;
  },

  async evaluateQuantityQuery(
    modelId: ModelId,
    query: QuantityQuery,
  ): Promise<QuantityQueryResult> {
    const { store } = must(modelId);

    if (query.sources.length === 0) throw new Error("A quantity query needs at least one result source.");
    const aliases = new Set<string>();
    for (const source of query.sources) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(source.alias)) {
        throw new Error(`Invalid source alias “${source.alias}”.`);
      }
      if (aliases.has(source.alias)) throw new Error(`Duplicate source alias “${source.alias}”.`);
      aliases.add(source.alias);
      if (source.kind !== "count" && (!source.setName?.trim() || !source.valueName?.trim())) {
        throw new Error(`Source “${source.alias}” needs a set and value name.`);
      }
    }

    const formula = query.formula?.trim() ?? "";
    if (!formula && query.sources.length !== 1) {
      throw new Error("Add a formula when the query has more than one result source.");
    }
    for (const identifier of formula.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
      if (!aliases.has(identifier)) throw new Error(`The formula uses unknown source “${identifier}”.`);
    }
    const calculate = formula ? compileQuantityExpression(formula) : null;

    // Query only product occurrences (`placedProducts`), alignments included.
    const placed = placedProducts(store);

    // Each entry is fixed text or a `/regex/` (see `text-match.ts`). A bad
    // pattern throws here, before any entity is read, with a message that says
    // which one.
    const wantedClasses = compileTextMatchers(query.filters.classes);
    const wantedPredefinedTypes = compileTextMatchers(query.filters.predefinedTypes);
    const wantedObjectTypes = compileTextMatchers(query.filters.objectTypes);
    const wantedMaterials = compileTextMatchers(query.filters.materials);
    const wantedMaterialCategories = compileTextMatchers(query.filters.materialCategories ?? []);
    // Null when the query names no classification, which is the common case —
    // the point being that nothing below then reads one.
    const wantedClassification = compileClassificationFilter({
      system: query.filters.classificationSystem,
      codes: query.filters.classificationCodes,
    });
    for (const condition of query.filters.properties) {
      compileTextMatcher(condition.setName);
      compileTextMatcher(condition.propertyName);
      if (/^\/.+\/[a-z]*$/.test(condition.value.trim())) compileTextMatcher(condition.value);
    }

    const candidateIds: number[] = [];
    for (const [rawType, ids] of store.entityIndex.byType) {
      const type = normalizeIfcTypeName(rawType);
      if (wantedClasses.length > 0 && !matchesAnyText(wantedClasses, type)) continue;
      for (const id of ids) {
        if (placed.size === 0 || placed.has(id)) candidateIds.push(id);
      }
    }
    candidateIds.sort((a, b) => a - b);

    const readPredefinedType = predefinedTypeReader(store);
    const rows: QuantityQueryResult["rows"] = [];
    for (const expressId of candidateIds) {
      const entity = store.getEntity(expressId);
      if (!entity) continue;
      const type = normalizeIfcTypeName(entity.type);
      const attributes = extractEntityAttributesOnDemand(store, expressId);
      const predefinedType = readPredefinedType(expressId);
      const objectType = attributes.objectType?.trim() ?? "";
      if (
        wantedPredefinedTypes.length > 0 &&
        !matchesAnyText(wantedPredefinedTypes, predefinedType)
      ) continue;
      if (wantedObjectTypes.length > 0 && !matchesAnyText(wantedObjectTypes, objectType)) continue;

      const materialFacts = flattenMaterials(extractAllMaterialsOnDemand(store, expressId));
      const materials = [
        ...new Set(
          materialFacts
            .map((material) => material.name?.trim())
            .filter((name): name is string => Boolean(name)),
        ),
      ];
      if (
        wantedMaterials.length > 0 &&
        !materials.some((material) => matchesAnyText(wantedMaterials, material))
      ) continue;
      if (
        wantedMaterialCategories.length > 0 &&
        !materialFacts.some(
          (material) =>
            material.category && matchesAnyText(wantedMaterialCategories, material.category.trim()),
        )
      ) continue;

      // After the attribute and material checks, before the property ones:
      // reading a classification walks a reference chain per element, which is
      // dearer than an attribute and cheaper than every property set.
      if (
        wantedClassification &&
        !matchesClassification(
          wantedClassification,
          extractClassificationsOnDemand(store, expressId),
        )
      ) continue;

      const toView = (
        sets: Array<{ name: string; properties: Array<{ name: string; value: unknown }> }>,
      ): PropertySetView[] =>
        sets.map((set) => ({
          name: set.name,
          properties: set.properties.map((property) => ({
            name: property.name,
            value: (property.value ?? null) as PropertyValue,
          })),
        }));

      const occurrenceProperties = toView(extractPropertiesOnDemand(store, expressId));
      const inherited = extractTypePropertiesOnDemand(store, expressId);
      const properties = [
        ...occurrenceProperties,
        ...toView(inherited?.properties ?? []),
      ];
      const propertyMatches = query.filters.properties.map((condition) =>
          matchesPropertyCondition(
            findSetValue(properties, condition.setName, condition.propertyName),
            condition.operator,
            condition.value,
          ));
      if (
        query.filters.propertyCombination === "any"
          ? propertyMatches.length > 0 && !propertyMatches.some(Boolean)
          : !propertyMatches.every(Boolean)
      ) continue;

      const quantities = toView(
        extractQuantitiesOnDemand(store, expressId).map((set) => ({
          name: set.name,
          properties: set.quantities,
        })),
      );
      const inputs: Record<string, PropertyValue> = {};
      for (const source of query.sources) {
        if (source.kind === "count") inputs[source.alias] = 1;
        else if (source.kind === "property") {
          inputs[source.alias] =
            findSetValue(properties, source.setName!, source.valueName!) ?? null;
        } else {
          inputs[source.alias] =
            findSetValue(quantities, source.setName!, source.valueName!) ?? null;
        }
      }

      let value: PropertyValue = inputs[query.sources[0].alias] ?? null;
      if (calculate) {
        const variables: Record<string, number> = {};
        let complete = true;
        for (const source of query.sources) {
          const input = inputs[source.alias];
          // An absent/empty source contributes zero to arithmetic. Keep the
          // raw input for inspection/export; actual nonnumeric values still
          // make the calculation invalid rather than silently becoming zero.
          const numeric = input === null || (typeof input === "string" && !input.trim())
            ? 0
            : asFiniteNumber(input);
          if (numeric === null) {
            complete = false;
            break;
          }
          variables[source.alias] = numeric;
        }
        if (!complete) value = null;
        else {
          try {
            value = calculate(variables);
          } catch {
            value = null;
          }
        }
      }

      rows.push({
        expressId,
        type,
        globalId: attributes.globalId,
        name: attributes.name,
        predefinedType,
        objectType,
        materials,
        inputs,
        value,
      });
    }

    let total = 0;
    let numericValues = 0;
    let valueCount = 0;
    for (const row of rows) {
      if (row.value !== null && row.value !== "") valueCount += 1;
      const numeric = asFiniteNumber(row.value);
      if (numeric === null) continue;
      total += numeric;
      numericValues += 1;
    }

    return {
      modelId,
      matchedCount: rows.length,
      valueCount,
      missingValueCount: rows.length - valueCount,
      total: numericValues > 0 ? total : null,
      rows,
    };
  },

  async getProperties(
    modelId: ModelId,
    expressId: number,
  ): Promise<PropertySetView[]> {
    const { store } = must(modelId);
    return extractPropertiesOnDemand(store, expressId).map((set) => ({
      name: set.name,
      globalId: set.globalId,
      properties: set.properties.map((property) => ({
        name: property.name,
        value: (property.value ?? null) as PropertySetView["properties"][number]["value"],
        dataType: property.dataType,
        values: property.values,
      })),
    }));
  },

  async getSpatialTree(modelId: ModelId): Promise<SpatialNodeView> {
    const { store } = must(modelId);
    const hierarchy = store.spatialHierarchy;
    if (!hierarchy) {
      // A file with no IfcProject aggregation still needs a root to hang the
      // entity list off, rather than the UI special-casing "no tree".
      return {
        expressId: 0,
        type: "IfcProject",
        name: must(modelId).summary.name,
        children: [],
        elementIds: [],
      };
    }
    return withElementParts(toSpatialNodeView(hierarchy.project), store);
  },

  async getGeometry(
    modelId: ModelId,
    options: GeometryOptions = {},
  ): Promise<ModelGeometry> {
    const { store } = must(modelId);

    const processor = new GeometryProcessor();
    await processor.init();

    // `withMaterializedAsync` scopes the contiguous copy of the source to this
    // call, so a 200 MB model is not held twice for the life of the session.
    const { result, annotations } = await store.source.withMaterializedAsync(async (bytes) => {
      const result = await processor.process(bytes);
      return { result, annotations: readAnnotations(processor, bytes, result.coordinateInfo) };
    });
    const grids = readGrids(store, result.coordinateInfo);

    options.onProgress?.({ phase: "geometry", percent: 100 });

    const info = result.coordinateInfo;
    const textures = new MeshTextureKeys();
    return {
      meshes: result.meshes
        // geometryClass 2 is an instanced *type template*: its occurrences are
        // emitted separately as class 0. Rendering it too draws every instanced
        // element twice, overlapping.
        .filter((mesh) => (mesh.geometryClass ?? 0) !== 2)
        .map((mesh) => ({
          expressId: mesh.expressId,
          type: mesh.ifcType ? normalizeIfcTypeName(mesh.ifcType) : undefined,
          // Absent means `positions` are already absolute — see MeshView.origin.
          origin: mesh.origin ? ([...mesh.origin] as Vec3) : ([0, 0, 0] as Vec3),
          positions: mesh.positions,
          normals: mesh.normals,
          indices: mesh.indices,
          color: mesh.color,
          ...textures.of(mesh),
        })),
      annotations,
      grids,
      coordinates: {
        originShift: resolveRenderOriginShift(info),
        originalBounds: toAabb(info.originalBounds),
        shiftedBounds: toAabb(info.shiftedBounds),
        hasLargeCoordinates:
          info.hasLargeCoordinates || info.wasmRtcOffset !== undefined,
        buildingRotation: info.buildingRotation,
        lengthUnitScale: info.lengthUnitScale,
      },
      totalTriangles: result.totalTriangles,
      totalVertices: result.totalVertices,
    };
  },

  async setEntityAttribute(
    modelId: ModelId,
    expressId: number,
    attribute: EditableAttribute,
    value: string,
  ): Promise<void> {
    const { editor } = must(modelId);
    editor.setAttribute(expressId, attribute, value);
  },

  /**
   * Project required fields for a single element, using the validator's
   * applicability semantics and effective values (occurrence overrides type).
   */
  async getIdsProperties(modelId, expressId, document): Promise<IdsPropertyView[]> {
    const model = must(modelId);
    const accessor = await idsAccessor(model.store);
    const entityType = accessor.getEntityType(expressId);
    if (!entityType) return [];
    const rows = new Map<string, IdsPropertyView>();
    // Same effective values and applicability checks as the validator, but
    // only for the selected element. Never scan/validate the whole model here.
    const sets = accessor.getPropertySets(expressId);
    const scales = resolveEntityMeasureScales(model.store, expressId);
    const displayUnit = (dataType?: string, mixed?: boolean): string | undefined => {
      if (!dataType || mixed) return undefined;
      const measure = measureUnit(dataType);
      // The accessor already converted measures to SI, including explicit
      // per-property units. A project symbol (e.g. mm) would mislabel metres.
      if (measure?.kind === "typed") return measure.defaultSymbol;
      if (measure?.kind === "monetary") return (scales.units?.monetary() ?? scales.fallbackUnits?.monetary())?.symbol;
      return undefined;
    };
    const label = (constraint: IDSConstraint) => constraint.type === "simpleValue"
      ? String(constraint.value) : formatConstraint(constraint);
    const schemaFamily = (schema: string) => schema.toUpperCase().replace(/^IFC4X3(?:_.*)?$/, "IFC4X3");
    const schema = schemaFamily(model.summary.schemaToken ?? model.summary.schema);
    const add = (id: string, kind: IdsPropertyView["kind"], name: string,
      values: PropertyValue[], specification: string, propertySet?: string, unit?: string) => {
      const previous = rows.get(id);
      if (previous) {
        if (!previous.specifications.includes(specification)) previous.specifications.push(specification);
        return;
      }
      rows.set(id, {
        id, kind, name, propertySet, values, unit,
        state: values.length === 0 ? "missing" : values.every((v) => v === null || v === "") ? "empty" : "present",
        specifications: [specification],
      });
    };
    for (const spec of (document as unknown as IDSDocument).specifications) {
      if (spec.maxOccurs === 0 || !spec.ifcVersions.some((version) => schemaFamily(version) === schema)) continue;
      if (!spec.applicability.facets.every((facet) => checkFacet(facet, expressId, accessor).passed)) continue;
      for (const requirement of spec.requirements) {
        if (requirement.optionality !== "required") continue;
        const facet = requirement.facet;
        if (facet.type === "property") {
          const matchingSets = sets.map((set, index) => ({ set, index }))
            .filter(({ set }) => matchConstraint(facet.propertySet, set.name));
          if (!matchingSets.length) {
            const setName = label(facet.propertySet);
            const name = label(facet.baseName);
            add(JSON.stringify(["missing", setName, name]), "property", name, [], spec.name, setName);
          }
          for (const { set, index } of matchingSets) {
            const properties = set.properties.map((property, p) => ({ property, p }))
              .filter(({ property }) => matchConstraint(facet.baseName, property.name));
            if (!properties.length) {
              const name = label(facet.baseName);
              add(JSON.stringify(["missing", index, name]), "property", name, [], spec.name, set.name);
            }
            for (const { property, p } of properties) {
              // Match names only: a wrong value/type must remain visible.
              add(JSON.stringify(["property", index, p]), "property", property.name,
                property.values?.length ? property.values : [property.value], spec.name, set.name,
                displayUnit(property.dataType, property.dataTypeMixed));
            }
          }
        } else if (facet.type === "attribute") {
          const names = facet.name.type === "simpleValue"
            ? [String(facet.name.value)]
            : (accessor.getAttributeNames?.(expressId) ?? []).filter((name) => matchConstraint(facet.name, name));
          if (!names.length) {
            const name = label(facet.name);
            add(JSON.stringify(["attribute", name]), "attribute", name, [], spec.name);
          }
          for (const name of names) {
            const value = accessor.getAttribute(expressId, name);
            const canonicalName = accessor.getAttributeNames?.(expressId).find((attribute) => attribute.toLowerCase() === name.toLowerCase()) ?? name;
            add(JSON.stringify(["attribute", name]), "attribute", name,
              value === undefined ? [] : [value], spec.name, undefined,
              displayUnit(getAttributeTypeForSchema(entityType, canonicalName, model.store.schemaVersion)));
          }
        }
      }
    }
    return [...rows.values()];
  },

  /**
   * Validate against an IDS document parsed by `lib/ifc/ids-document.ts`.
   * The engine's data accessor projects the IFC; this method translates its
   * report into our vendor-neutral views. Parsing stays on the main thread
   * because workers have no DOMParser.
   */
  async validateIds(
    modelId: ModelId,
    document: EngineIdsDocument,
    options: IdsValidationOptions = {},
  ): Promise<IdsModelReport> {
    const model = must(modelId);
    const document_ = document as unknown as IDSDocument;

    const report = await validateIDS(
      document_,
      await idsAccessor(model.store),
      {
        modelId,
        // The exact FILE_SCHEMA token when the file carried one: the engine
        // scopes some facet semantics (the IFC2X3 occurrence/type mapping) by
        // schema, so `IFC4X3_ADD2` is worth more here than `IFC4X3`.
        schemaVersion: model.summary.schemaToken ?? model.summary.schema,
        entityCount: model.summary.entityCount,
      },
      {
        // Off by default. A large model against a large IDS produces millions
        // of passing rows that nothing renders, and holding them all is what
        // makes a validation run out of memory rather than merely take a while.
        includePassingEntities: options.includePassingEntities ?? false,
        onProgress: options.onProgress
          ? (progress) =>
              options.onProgress!({
                phase: progress.phase,
                specificationIndex: progress.specificationIndex,
                totalSpecifications: progress.totalSpecifications,
                percent: progress.percentage,
              })
          : undefined,
      },
    );

    // Requirement labels for checks no entity result describes — those every
    // element passed. The engine words a requirement the same way whether or
    // not it failed, so the label from a result is used wherever there is one.
    const describe = createTranslationService("en");
    const specifications: IdsSpecificationResultView[] =
      report.specificationResults.map((result, index) => ({
        index,
        requirements: (document_.specifications[index]?.requirements ?? []).map((requirement) => {
          const seen = result.entityResults
            .flatMap((entity) => entity.requirementResults)
            .find((check) => check.requirement?.id === requirement.id);
          return {
            id: requirement.id,
            label: seen?.checkedDescription ?? describe.describeRequirement(requirement),
            optionality: requirement.optionality,
            instructions: requirement.instructions,
          };
        }),
        name: result.specification.name,
        description: result.specification.description,
        status: result.status,
        applicableCount: result.applicableCount,
        passedCount: result.passedCount,
        failedCount: result.failedCount,
        passRate: result.passRate,
        cardinality: result.cardinalityResult
          ? {
              passed: result.cardinalityResult.passed,
              actualCount: result.cardinalityResult.actualCount,
              message: result.cardinalityResult.message,
            }
          : undefined,
        // The engine's reason for a specification it could not evaluate; it
        // reports one as failed with no applicable element, which the
        // aggregation would otherwise read as "nothing applied".
        error: result.error,
        entities: result.entityResults.map((entity) => ({
          expressId: entity.expressId,
          type: entity.entityType,
          name: entity.entityName,
          globalId: entity.globalId,
          passed: entity.passed,
          requirements: entity.requirementResults.map((raw) => {
            const requirement = namePropertySet(raw, describe);
            return {
              requirementId: requirement.requirement?.id,
              status: requirement.status,
              facetType: requirement.facetType,
              description: requirement.checkedDescription,
              failureReason: requirement.failureReason,
              field: requirement.failure?.field,
              actual: requirement.failure?.actual ?? requirement.actualValue,
              expected: requirement.failure?.expected ?? requirement.expectedValue,
            };
          }),
        })),
      }));

    // IDS 3 reports metadata for a model list, even on this single-model path.
    const modelInfo = report.modelInfo.find((info) => info.modelId === modelId);
    if (!modelInfo) throw new Error("IDS report is missing the validated model.");

    return {
      modelId,
      schemaVersion: modelInfo.schemaVersion,
      entityCount: modelInfo.entityCount,
      specifications,
    };
  },

  async getGeoreferencing(modelId: ModelId): Promise<GeoreferenceView> {
    const { store } = must(modelId);
    const info = extractGeoreferencingOnDemand(store);
    const site = readSiteLocation(store);
    const context = readRepresentationContext(store);
    const lengthUnitScale = store.lengthUnitScale ?? 1;
    // An IfcRigidOperation (IFC 4.3, read since @ifc-lite/parser 9.9) to a
    // geographic CRS offsets the model in degrees of longitude and latitude.
    // Everything here reads a map conversion as projected map coordinates,
    // so that one stays unread, as it was before; to a projected CRS it is a
    // plain shift, which is a map conversion without rotation or scale.
    const geographicShift = info?.source === "rigidOperation" && info.projectedCRS?.kind === "geographic";

    // With neither an IfcMapConversion nor an IfcProjectedCRS, the engine makes
    // both up from IfcSite: longitude as eastings, latitude as northings, in
    // EPSG:4326. The file states neither, so neither is passed on — it graded
    // such a file LoGeoRef 50. The site itself is read separately above.
    const madeUpFromSite = info?.source === "siteLocation";

    if (!info?.hasGeoreference || geographicShift || madeUpFromSite) {
      return {
        // A WorldCoordinateSystem offset or a TrueNorth is georeferencing of a
        // sort (LoGeoRef 20/30); reporting "none" would hide it from the grader.
        hasGeoreference: Boolean(site),
        source: site ? "siteLocation" : undefined,
        site,
        context,
        lengthUnitScale,
      };
    }

    return {
      hasGeoreference: true,
      source: info.source,
      site,
      context,
      lengthUnitScale,
      mapConversion: info.mapConversion
        ? {
            eastings: info.mapConversion.eastings,
            northings: info.mapConversion.northings,
            orthogonalHeight: info.mapConversion.orthogonalHeight,
            xAxisAbscissa: info.mapConversion.xAxisAbscissa,
            xAxisOrdinate: info.mapConversion.xAxisOrdinate,
            scale: info.mapConversion.scale,
          }
        : undefined,
      projectedCRS: info.projectedCRS
        ? {
            name: info.projectedCRS.name,
            description: info.projectedCRS.description,
            geodeticDatum: info.projectedCRS.geodeticDatum,
            verticalDatum: info.projectedCRS.verticalDatum,
            mapProjection: info.projectedCRS.mapProjection,
            mapZone: info.projectedCRS.mapZone,
            mapUnit: info.projectedCRS.mapUnit,
            mapUnitScale: info.projectedCRS.mapUnitScale,
            mapUnitResolved: info.projectedCRS.mapUnitResolved,
          }
        : undefined,
      angleToGridNorth:
        computeAngleToGridNorth(
          info.mapConversion?.xAxisAbscissa,
          info.mapConversion?.xAxisOrdinate,
        ) ?? undefined,
    };
  },

  async setGeoreferencing(
    modelId: ModelId,
    patch: GeoreferencePatch,
  ): Promise<void> {
    const model = must(modelId);
    // Merged rather than replaced: the georef panel edits the CRS and the map
    // conversion in separate steps.
    model.georefPatch = {
      mapConversion: {
        ...model.georefPatch?.mapConversion,
        ...patch.mapConversion,
      },
      projectedCRS: {
        ...model.georefPatch?.projectedCRS,
        ...patch.projectedCRS,
      },
      site: { ...model.georefPatch?.site, ...patch.site },
    };
  },

  async exportStep(
    modelId: ModelId,
    options: StepExportOptions = {},
  ): Promise<StepExportResult> {
    const { store, view, summary, georefPatch } = must(modelId);
    const exporter = new StepExporter(store, view);

    const patch = options.georeference ?? georefPatch;

    const result = await exporter.exportAsync({
      schema: (options.schema ?? summary.schema) as
        | "IFC2X3"
        | "IFC4"
        | "IFC4X3"
        | "IFC5",
      filename: options.filename ?? summary.name,
      author: options.author,
      organization: options.organization,
      application: "DiCE-IFC",
      georefMutations: patch
        ? {
            mapConversion: patch.mapConversion,
            projectedCRS: patch.projectedCRS,
          }
        : undefined,
    });

    let content = result.content;
    const warnings = [...result.stats.warnings];

    // The exporter has no field for the site's position, so it is written onto
    // the IfcSite line afterwards (see `step-site.ts`).
    const siteEdit = patch?.site;
    if (
      siteEdit &&
      (siteEdit.latitude !== undefined ||
        siteEdit.longitude !== undefined ||
        siteEdit.elevation !== undefined)
    ) {
      const siteId = store.entityIndex.byType.get(typeKey("IfcSite"))?.[0];
      const latitude = attributeIndex("IfcSite", "RefLatitude");
      const longitude = attributeIndex("IfcSite", "RefLongitude");
      const elevation = attributeIndex("IfcSite", "RefElevation");
      const written =
        latitude >= 0 && longitude >= 0
          ? writeSiteLocation(content, siteId, siteEdit, { latitude, longitude, elevation })
          : null;
      if (written) content = written;
      else warnings.push("The model has no IfcSite, so its location was not written.");
    }

    return {
      content,
      entityCount: result.stats.entityCount,
      byteLength: content.byteLength,
      warnings,
    };
  },

  async getComparisonFingerprints(modelId: ModelId): Promise<ModelFingerprints> {
    const { store } = must(modelId);

    // A second mesh pass with hashing on, rather than hashing on every load:
    // comparing is occasional, and the pass costs about what loading did.
    // The meshes themselves are dropped; only each element's hash and world
    // box are kept, which is also why this never touches the renderer.
    const processor = new GeometryProcessor();
    processor.enableGeometryHashes();
    // Since 0.13 the fingerprint builders and the classifier run in the diff
    // package's own small wasm build (`@ifc-lite/wasm/diff`, ~0.8 MB, the
    // same `@ifc-lite/wasm` the geometry uses), loaded once per worker here.
    await Promise.all([processor.init(), initDiff()]);
    const result = await store.source.withMaterializedAsync((bytes) => processor.process(bytes));
    const geometry = new Map<number, { hash: string; aabb?: Aabb }>();
    for (const mesh of result.meshes) {
      // Class 2 is an instanced type template; its occurrences come as class 0.
      if ((mesh.geometryClass ?? 0) === 2 || mesh.geometryHash === undefined) continue;
      if (geometry.has(mesh.expressId)) continue; // every submesh carries the element's own
      geometry.set(mesh.expressId, {
        // A string, not the engine's bigint: the same representation on both
        // sides is all the diff asks, and a string clones anywhere.
        hash: mesh.geometryHash.toString(),
        aabb: mesh.geometryAabb
          ? { min: [...mesh.geometryAabb.min] as Vec3, max: [...mesh.geometryAabb.max] as Vec3 }
          : undefined,
      });
    }

    let ids = [...placedProducts(store)];
    if (ids.length === 0) ids = [...geometry.keys()]; // no spatial structure: what is drawn
    const containers = containerPaths(store);

    const elements: ComparisonFingerprint[] = [];
    for (const expressId of ids.sort((a, b) => a - b)) {
      const entity = store.getEntity(expressId);
      if (!entity) continue;
      const key = extractEntityAttributesOnDemand(store, expressId).globalId;
      if (!key) continue; // nothing to pair it by across revisions
      const ifcType = normalizeIfcTypeName(entity.type);
      const input = dataFingerprintInput(store, expressId, ifcType);
      const shape = geometry.get(expressId);
      elements.push({
        key,
        expressId,
        ifcType,
        name: input.name ?? "",
        dataHash: buildDataFingerprint(input),
        components: buildComponentFingerprints(input),
        geometryHash: shape?.hash,
        aabb: shape?.aabb,
        container: containers.get(expressId) || undefined,
      });
    }
    return { modelId, elements };
  },

  async compareModels(
    base: ModelFingerprints,
    head: ModelFingerprints,
    options: ComparisonOptions,
  ): Promise<ModelComparison> {
    await initDiff(); // the base model's worker may not have fingerprinted itself
    const names = new Map<Fingerprint, string>();
    const convert = (elements: ComparisonFingerprint[]) =>
      elements.map((element) => {
        const fingerprint = toEngineFingerprint(element);
        names.set(fingerprint, element.name);
        return fingerprint;
      });
    const diff = diffModels(convert(base.elements), convert(head.elements), {
      scope: options.scope,
      matchUnpairedByContent: options.matchByContent,
      excludeTypes: options.excludeTypes,
    });
    return toComparison(diff, options, names);
  },
};

// ---------------------------------------------------------------------------
// Model comparison (@ifc-lite/diff)
// ---------------------------------------------------------------------------

/**
 * Names from the project down to each contained element's storey or space,
 * joined by "/". Names, not GlobalIds: a from-scratch re-export re-GUIDs the
 * storeys too, and that is not the element moving.
 */
function containerPaths(store: IfcDataStore): Map<number, string> {
  const paths = new Map<number, string>();
  const hierarchy = store.spatialHierarchy;
  if (!hierarchy) return paths;
  const walk = (node: SpatialNodeView, parent: string) => {
    const path = parent ? `${parent}/${node.name}` : node.name;
    for (const id of node.elementIds) paths.set(id, path);
    if (node.type === "IfcSpace" && !paths.has(node.expressId)) paths.set(node.expressId, parent);
    for (const child of node.children) walk(child, path);
  };
  walk(toSpatialNodeView(hierarchy.project), "");
  return paths;
}

/** What the data hash covers, read from the store as the diff engine expects it. */
function dataFingerprintInput(store: IfcDataStore, expressId: number, ifcType: string): DataFingerprintInput {
  const attributes = extractEntityAttributesOnDemand(store, expressId);
  const own = extractAllEntityAttributes(store, expressId);
  const predefined = own.find((attribute) => attribute.name === "PredefinedType")?.value;
  const typeObject = typeObjectFor(store, expressId);
  const typeName = typeObject?.attributes.find((attribute) => attribute.name === "Name")?.value;
  return {
    ifcType,
    name: attributes.name,
    description: attributes.description,
    objectType: attributes.objectType,
    predefinedType: predefined === undefined || predefined === "" ? undefined : String(predefined),
    propertySets: extractPropertiesOnDemand(store, expressId).map((set) => ({
      name: set.name,
      properties: set.properties.map((property) => ({ name: property.name, value: property.value ?? null })),
    })),
    quantitySets: extractQuantitiesOnDemand(store, expressId).map((set) => ({
      name: set.name,
      quantities: set.quantities.map((quantity) => ({ name: quantity.name, value: quantity.value ?? null })),
    })),
    // By name and class, never GlobalId: a type object is re-GUIDed by a fresh
    // export too, and that would mark every typed element changed.
    typeAssignments: typeObject
      ? [{ name: typeName === undefined ? undefined : String(typeName), type: typeObject.type }]
      : [],
  };
}

type Fingerprint = EntityFingerprint<number>;

function toEngineFingerprint(element: ComparisonFingerprint): Fingerprint {
  return {
    key: element.key,
    ifcType: element.ifcType,
    dataHash: element.dataHash,
    components: element.components,
    geometryHash: element.geometryHash,
    aabb: element.aabb,
    container: element.container,
    ref: element.expressId,
  };
}

/** The pairs content matching committed to, one-to-one. Anything else is the engine abstaining. */
const COMMITTED_MATCHES = new Set<string>(["renamed", "moved", "reshaped", "respecified"]);

/**
 * The engine's answer in the adapter's words.
 *
 * Content matching *retires* what it pairs — those elements leave `entries`
 * and `counts` and appear only under `contentMatches` — so a committed 1:1
 * pair is put back here as one entry (a re-GUIDed element that is otherwise
 * identical is `unchanged`), and anything it could not decide goes back as
 * the added and deleted elements it was.
 */
function toComparison(
  diff: ReturnType<typeof diffModels<number>>,
  options: ComparisonOptions,
  names: Map<Fingerprint, string>,
): ModelComparison {
  const nameOf = (fingerprint: Fingerprint | undefined) => (fingerprint ? names.get(fingerprint) ?? "" : "");
  const entries: ComparisonEntry[] = diff.entries.map((entry) => {
    const either = entry.head ?? entry.base!;
    return {
      key: entry.key,
      state: entry.state,
      changeKinds: entry.changeKinds,
      changedComponents: entry.changedComponents ?? [],
      ifcType: either.ifcType,
      name: nameOf(entry.head) || nameOf(entry.base),
      baseExpressId: entry.base?.ref,
      headExpressId: entry.head?.ref,
    };
  });

  let ambiguousGroups = 0;
  for (const match of diff.contentMatches ?? []) {
    if (COMMITTED_MATCHES.has(match.kind) && match.base.length === 1 && match.head.length === 1) {
      const [base] = match.base;
      const [head] = match.head;
      const kind = match.kind as ContentMatchKind;
      const changeKinds: ComparisonEntry["changeKinds"] =
        kind === "respecified" ? ["data"] : kind === "renamed" ? [] : ["geometry"];
      entries.push({
        key: head.key,
        state: changeKinds.length === 0 ? "unchanged" : "modified",
        changeKinds,
        changedComponents: match.changedComponents ?? [],
        ifcType: head.ifcType,
        name: nameOf(head) || nameOf(base),
        baseExpressId: base.ref,
        headExpressId: head.ref,
        contentMatch: kind,
      });
      continue;
    }
    ambiguousGroups += 1;
    for (const base of match.base) {
      entries.push({ key: base.key, state: "deleted", changeKinds: [], changedComponents: [], ifcType: base.ifcType, name: nameOf(base), baseExpressId: base.ref });
    }
    for (const head of match.head) {
      entries.push({ key: head.key, state: "added", changeKinds: [], changedComponents: [], ifcType: head.ifcType, name: nameOf(head), headExpressId: head.ref });
    }
  }

  const counts: Record<ComparisonState, number> = { added: 0, deleted: 0, modified: 0, unchanged: 0 };
  for (const entry of entries) counts[entry.state] += 1;
  return { options, counts, entries, excludedTypes: diff.excludedTypes, ambiguousGroups };
}

/** Drops every loaded model. Used by tests and by "close all" in the viewer. */
export function resetIfcLiteAdapter(): void {
  models.clear();
  nextModelSeq = 0;
}

/**
 * The model's own textures, keyed so meshes that share an image share one copy.
 * An `IfcImageTexture` is keyed by its `IfcSurfaceTexture`; pixels in the file
 * come without an id, so they are keyed by what they are (size and a hash), and
 * meshes with the same pixels are given the same array.
 */
type TexturePixels = NonNullable<MeshTextureView["pixels"]>;

class MeshTextureKeys {
  private byArray = new WeakMap<Uint8Array, TexturePixels & { key: string }>();
  private byKey = new Map<string, TexturePixels>();

  of(mesh: {
    uvs?: Float32Array;
    texture?: { rgba: Uint8Array; width: number; height: number; repeatS: boolean; repeatT: boolean };
    textureRef?: { textureId: number; url: string; repeatS: boolean; repeatT: boolean };
  }): Pick<MeshView, "uvs" | "texture"> {
    if (!mesh.uvs || mesh.uvs.length === 0) return {};
    if (mesh.textureRef) {
      const ref = mesh.textureRef;
      return {
        uvs: mesh.uvs,
        texture: { key: `ref:${ref.textureId}`, repeatS: ref.repeatS, repeatT: ref.repeatT, url: ref.url },
      };
    }
    if (mesh.texture && mesh.texture.width > 0 && mesh.texture.height > 0) {
      const { rgba, width, height, repeatS, repeatT } = mesh.texture;
      let known = this.byArray.get(rgba);
      if (!known) {
        const key = `px:${width}x${height}:${fnv1a(rgba)}`;
        const pixels = this.byKey.get(key) ?? { rgba, width, height };
        this.byKey.set(key, pixels);
        known = { ...pixels, key };
        this.byArray.set(rgba, known);
      }
      return {
        uvs: mesh.uvs,
        texture: { key: known.key, repeatS, repeatT, pixels: { rgba: known.rgba, width, height } },
      };
    }
    return {};
  }
}

/** FNV-1a over every byte: textures in a file are small, and a key must not collide. */
function fnv1a(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return `${bytes.length}-${(hash >>> 0).toString(16)}`;
}
