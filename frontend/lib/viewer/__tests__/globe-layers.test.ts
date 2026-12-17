import { afterEach, describe, expect, it, vi } from "vitest";

import {
  availableImagery,
  defaultImagery,
  drawableImagery,
  isGoogleImagery,
  osmConfigured,
  tileTemplateOrigin,
} from "../globe-layers";

afterEach(() => vi.unstubAllEnvs());

describe("the map under the globe", () => {
  it("leads with OpenStreetMap, and starts on it, when the deployment names a tile service", () => {
    vi.stubEnv("NEXT_PUBLIC_OSM_TILE_URL", "https://api.maptiler.com/maps/openstreetmap/256/{z}/{x}/{y}.jpg?key=k");
    expect(osmConfigured()).toBe(true);
    expect(defaultImagery()).toBe("osm");
    expect(availableImagery()).toEqual(["osm", "roadmap", "satellite", "satellite-labels", "none"]);
    expect(drawableImagery("osm")).toBe("osm");
  });

  it("keeps Google's road map as the default, and offers no OSM, without one", () => {
    vi.stubEnv("NEXT_PUBLIC_OSM_TILE_URL", "");
    expect(osmConfigured()).toBe(false);
    expect(defaultImagery()).toBe("roadmap");
    expect(availableImagery()).toEqual(["roadmap", "satellite", "satellite-labels", "none"]);
    // A project saved where OSM was configured.
    expect(drawableImagery("osm")).toBe("roadmap");
    expect(drawableImagery("satellite")).toBe("satellite");
  });

  it("tells Google's maps from the others", () => {
    expect(isGoogleImagery("roadmap")).toBe(true);
    expect(isGoogleImagery("satellite-labels")).toBe(true);
    expect(isGoogleImagery("osm")).toBe(false);
    expect(isGoogleImagery("none")).toBe(false);
  });
});

describe("tileTemplateOrigin, for the CSP", () => {
  it("is the template's origin, port included, without path or query", () => {
    expect(tileTemplateOrigin("https://api.maptiler.com/maps/openstreetmap/256/{z}/{x}/{y}.jpg?key=k")).toBe(
      "https://api.maptiler.com",
    );
    expect(tileTemplateOrigin("http://localhost:8080/tiles/{z}/{x}/{y}.png")).toBe("http://localhost:8080");
  });

  it("turns a {s} subdomain into a wildcard", () => {
    expect(tileTemplateOrigin("https://{s}.tile.thunderforest.com/atlas/{z}/{x}/{y}.png")).toBe(
      "https://*.tile.thunderforest.com",
    );
  });

  it("is empty for anything that could widen the policy", () => {
    expect(tileTemplateOrigin("")).toBe("");
    expect(tileTemplateOrigin("/tiles/{z}/{x}/{y}.png")).toBe("");
    expect(tileTemplateOrigin("data:image/png;base64,AAAA")).toBe("");
    expect(tileTemplateOrigin("https://{z}.example.org/{x}/{y}.png")).toBe("");
    expect(tileTemplateOrigin("https://a.example.org; script-src *")).toBe("");
  });
});
