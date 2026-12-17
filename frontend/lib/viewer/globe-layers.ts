/**
 * The 3D world context's layers, apart from the store so the project format can
 * name them without importing the globe.
 */
export const GLOBE_LAYERS = [
  "terrain",
  "osm-buildings",
  "google-photorealistic",
  "ion-asset",
  "tileset-url",
] as const;
export type GlobeLayerId = (typeof GLOBE_LAYERS)[number];

/**
 * The map draped over the terrain (ADR 003, amended 2026-12-16).
 *
 * OpenStreetMap first, and the default, when the deployment names a raster
 * tile service for it (`NEXT_PUBLIC_OSM_TILE_URL`); Google Maps 2D, through
 * Cesium ion, as the alternative — and the default when no OSM service is
 * configured, as before. Apart from the layer, so OSM Buildings and a city
 * model can sit on any of them alike.
 */
export const GLOBE_IMAGERY = ["osm", "roadmap", "satellite", "satellite-labels", "none"] as const;
export type GlobeImageryId = (typeof GLOBE_IMAGERY)[number];

/** The maps that are Google's, through Cesium ion. */
export type GoogleImageryId = Exclude<GlobeImageryId, "osm" | "none">;

export function isGoogleImagery(imagery: GlobeImageryId): imagery is GoogleImageryId {
  return imagery !== "osm" && imagery !== "none";
}

/**
 * The OpenStreetMap raster tiles' URL template — `{z}`, `{x}`, `{y}`, and
 * optionally `{s}` for a/b/c subdomains — or "" when none is configured.
 *
 * A deployment's choice, never OSM's own `tile.openstreetmap.org`, whose usage
 * policy rules out an application like this one (ADR 003): MapTiler, Stadia,
 * Thunderforest, a self-hosted server. Its origin joins the CSP from the same
 * variable (`proxy.ts`, `tileTemplateOrigin`), so the menu entry and the CSP
 * cannot disagree.
 */
export function osmTileUrl(): string {
  return (process.env.NEXT_PUBLIC_OSM_TILE_URL ?? "").trim();
}

/** The tile service's own credit, if its terms want one beside OSM's ("© MapTiler"). */
export function osmTileCredit(): string {
  return (process.env.NEXT_PUBLIC_OSM_TILE_ATTRIBUTION ?? "").trim();
}

export function osmConfigured(): boolean {
  return tileTemplateOrigin(osmTileUrl()) !== "";
}

/** The maps this deployment can draw, in the menu's order: OSM first when it has one. */
export function availableImagery(): GlobeImageryId[] {
  return GLOBE_IMAGERY.filter((id) => id !== "osm" || osmConfigured());
}

/** OpenStreetMap when the deployment has it, otherwise Google's road map. */
export function defaultImagery(): GlobeImageryId {
  return osmConfigured() ? "osm" : "roadmap";
}

/** A map this deployment cannot draw (OSM from a project saved elsewhere) becomes Google's road map. */
export function drawableImagery(imagery: GlobeImageryId): GlobeImageryId {
  return imagery === "osm" && !osmConfigured() ? "roadmap" : imagery;
}

/**
 * The origin a tile URL template is fetched from, as a CSP source: "" when it
 * is not an http(s) URL. A `{s}` in the host becomes `*`
 * (`https://{s}.tile.example.org/…` → `https://*.tile.example.org`). Parsed by
 * hand: `new URL` refuses braces in a host.
 */
export function tileTemplateOrigin(template: string): string {
  const match = /^(https?):\/\/([^/?#]+)/i.exec(template.trim());
  if (!match) return "";
  const host = match[2].replace(/\{s\}/g, "*");
  if (!/^(\*\.)?[a-z0-9.-]+(:\d+)?$/i.test(host)) return "";
  return `${match[1].toLowerCase()}://${host.toLowerCase()}`;
}

/**
 * Cesium ion's Google Maps 2D assets. Global asset IDs, the same for every
 * ion account — read from `GET /v1/assets/{id}` with this deployment's token:
 * 3830182 "Google Maps 2D Satellite", 3830183 "… Satellite with Labels",
 * 3830184 "… Roadmap". ion proxies the tiles through
 * `assets.ion.cesium.com/proxy/<id>`, so no Google origin is needed.
 */
export const GOOGLE_2D_ASSETS: Record<GoogleImageryId, { assetId: number; mapType: "roadmap" | "satellite" }> = {
  roadmap: { assetId: 3830184, mapType: "roadmap" },
  satellite: { assetId: 3830182, mapType: "satellite" },
  "satellite-labels": { assetId: 3830183, mapType: "satellite" },
};
