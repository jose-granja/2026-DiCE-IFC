/** Semantic IFC groups exposed by the viewer's visibility settings. */
export const TYPE_VISIBILITY_CATEGORIES = [
  "spaces",
  "spatialZones",
  "openings",
  "excavations",
  "virtualElements",
  "site",
  "annotations",
  "grids",
] as const;

export type TypeVisibilityCategory =
  (typeof TYPE_VISIBILITY_CATEGORIES)[number];

export type TypeVisibilityState = Record<TypeVisibilityCategory, boolean>;

/**
 * IFC Lite-style first-load visibility. Volumes and void helpers obscure the
 * physical model, so they start hidden while spatial zones and context stay on.
 */
export const DEFAULT_TYPE_VISIBILITY: TypeVisibilityState = {
  spaces: false,
  spatialZones: true,
  openings: false,
  excavations: false,
  virtualElements: false,
  site: true,
  annotations: true,
  grids: true,
};

const IFC_TYPE_TO_CATEGORY: Record<string, TypeVisibilityCategory> = {
  IFCSPACE: "spaces",
  IFCSPATIALZONE: "spatialZones",
  IFCOPENINGELEMENT: "openings",
  IFCEARTHWORKSCUT: "excavations",
  IFCVIRTUALELEMENT: "virtualElements",
  IFCSITE: "site",
  IFCANNOTATION: "annotations",
  IFCGRID: "grids",
};

export function typeVisibilityCategory(
  ifcType: string | undefined,
): TypeVisibilityCategory | undefined {
  return ifcType
    ? IFC_TYPE_TO_CATEGORY[ifcType.replaceAll("_", "").toUpperCase()]
    : undefined;
}

/** The switch of a class that only voids another element, or undefined for anything else. */
export function voidCategory(
  ifcType: string | undefined,
): "openings" | "excavations" | undefined {
  const category = typeVisibilityCategory(ifcType);
  return category === "openings" || category === "excavations" ? category : undefined;
}

/** Whether a class is always drawn see-through: a cut's solid would cover the ground it opens. */
export function isSeeThroughType(ifcType: string | undefined): boolean {
  return typeVisibilityCategory(ifcType) === "excavations";
}

/** What a cut is drawn in: see-through in its own colour, usually the ground's, it cannot be made out. */
export const CUT_COLOUR = "#ea580c";

/**
 * A lens's or a comparison's colours with every cut's beneath them, or null
 * when there is nothing to colour.
 */
export function withCutColours(
  colours: ReadonlyMap<string, string> | null | undefined,
  typeByRef: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> | null {
  const cuts = new Map<string, string>();
  for (const [key, type] of typeByRef) if (isSeeThroughType(type)) cuts.set(key, CUT_COLOUR);
  if (cuts.size === 0) return colours ?? null;
  for (const [key, colour] of colours ?? []) cuts.set(key, colour);
  return cuts;
}

export function defaultTypeVisibility(): TypeVisibilityState {
  return { ...DEFAULT_TYPE_VISIBILITY };
}
