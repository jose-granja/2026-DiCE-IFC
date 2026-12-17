// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import GeorefReportPanel from "@/app/(home)/georef/_components/GeorefReportPanel";
import type { GeoreferenceView, MapConversionView, ProjectedCrsView } from "@/lib/ifc/types";
import en from "@/messages/en.json";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const POSITION = { eastings: -37500.5, northings: 195000.25, orthogonalHeight: 25 };
const CRS: ProjectedCrsView = { name: "EPSG:3763" };

function render(mapConversion?: MapConversionView, projectedCRS: ProjectedCrsView | undefined = CRS, lengthUnitScale = 1) {
  const view: GeoreferenceView = { hasGeoreference: true, mapConversion, projectedCRS, lengthUnitScale };
  act(() =>
    root.render(
      <NextIntlClientProvider locale="en" messages={en}>
        <GeorefReportPanel view={view} />
      </NextIntlClientProvider>,
    ),
  );
}

const attributes = (entity: string) =>
  Object.fromEntries(
    [...container.querySelectorAll(`[data-attributes="${entity}"] dt`)].map((term) => [
      term.textContent,
      term.nextElementSibling?.textContent,
    ]),
  );

describe("the IfcMapConversion row of the report", () => {
  it("lists the position, both rotation components, the angle they make, and the scale", () => {
    render({ ...POSITION, xAxisAbscissa: 0.9848077530122081, xAxisOrdinate: 0.17364817766693041, scale: 0.9996 });
    expect(attributes("IfcMapConversion")).toEqual({
      Eastings: "-37500.500",
      Northings: "195000.250",
      OrthogonalHeight: "25.000",
      XAxisAbscissa: "0.984807753",
      XAxisOrdinate: "0.1736481777",
      "Grid rotation": "10.0000°",
      Scale: "0.9996",
    });
    // Rounded to fit; the file's exact value is the tooltip.
    expect(container.querySelector("[title='0.17364817766693041']")).not.toBeNull();
    // The position is in the list, not repeated as a sentence above it.
    expect(container.textContent).not.toContain("E -37500.500");
  });

  it("signs a clockwise rotation, and reads the pair as a direction of any length", () => {
    render({ ...POSITION, xAxisAbscissa: 2, xAxisOrdinate: -2 });
    expect(attributes("IfcMapConversion")["Grid rotation"]).toBe("-45.0000°");
  });

  it("marks a default the file does not state as not set", () => {
    render(POSITION);
    expect(attributes("IfcMapConversion")).toMatchObject({
      XAxisAbscissa: "1 (not set)",
      XAxisOrdinate: "0 (not set)",
      "Grid rotation": "0.0000°",
      Scale: "1 (not set)",
    });
  });

  it("keeps the warning beside the values of a placeholder", () => {
    render({ eastings: 0, northings: 0, orthogonalHeight: 0 });
    expect(attributes("IfcMapConversion").Eastings).toBe("0.000");
    expect(container.textContent).toContain(en.viewer.georefPanel.reportPanel.checks.mapConversionPlaceholder.detail);
  });

  it("lists nothing when there is no map conversion", () => {
    render(undefined);
    expect(attributes("IfcMapConversion")).toEqual({});
  });
});

describe("the IfcProjectedCRS row of the report", () => {
  it("lists every attribute", () => {
    render(POSITION, {
      name: "EPSG:3763",
      description: "ETRS89 / Portugal TM06",
      geodeticDatum: "ETRS89",
      verticalDatum: "Cascais height",
      mapProjection: "Transverse Mercator",
      mapZone: "PT-TM06",
      mapUnit: "METRE",
      mapUnitResolved: true,
    });
    expect(attributes("IfcProjectedCRS")).toEqual({
      Name: "EPSG:3763",
      Description: "ETRS89 / Portugal TM06",
      GeodeticDatum: "ETRS89",
      VerticalDatum: "Cascais height",
      MapProjection: "Transverse Mercator",
      MapZone: "PT-TM06",
      MapUnit: "METRE",
    });
  });

  it("says which are not set, a blank one included", () => {
    render(POSITION, { name: "EPSG:3763", mapZone: " " });
    expect(attributes("IfcProjectedCRS")).toMatchObject({
      Name: "EPSG:3763",
      Description: "Not set",
      MapZone: "Not set",
      MapUnit: "Not set",
    });
  });

  it("gives the EPSG code a name without one was recognised as", () => {
    render(POSITION, { name: "ETRS89 / Portugal TM06" });
    expect(attributes("IfcProjectedCRS")).toMatchObject({ Name: "ETRS89 / Portugal TM06", EPSG: "3763" });
  });

  it("does not show the engine's default unit as the file's", () => {
    render(POSITION, { name: "EPSG:3763", mapUnit: "METRE", mapUnitResolved: false });
    expect(attributes("IfcProjectedCRS").MapUnit).toBe("Not recognised");
  });
});

describe("map coordinates that are not in metres", () => {
  const FULL = {
    ...POSITION,
    xAxisAbscissa: 1,
    xAxisOrdinate: 0,
    scale: 1,
  };
  const warning = () => container.querySelector("[data-map-unit-warning]");

  it("warns with the unit, since the app reads them as metres", () => {
    render(FULL, { name: "EPSG:3763", mapUnit: "MILLIMETRE", mapUnitScale: 0.001, mapUnitResolved: true });
    expect(warning()?.textContent).toContain("MapUnit is MILLIMETRE");
    expect(warning()?.closest("li")?.querySelector("[aria-label='Warning']")).not.toBeNull();
    // The file is still fully georeferenced: the limit is this app's.
    expect(container.textContent).toContain("LoGeoRef 50");
    expect(container.textContent).toContain("Fully georeferenced");
  });

  it("warns when MapUnit is not set and the project is not in metres", () => {
    render(FULL, { name: "EPSG:3763" }, 0.001);
    expect(warning()?.textContent).toContain("MapUnit is not set");
  });

  it("warns when the unit could not be read", () => {
    render(FULL, { name: "EPSG:3763", mapUnit: "METRE", mapUnitScale: 1, mapUnitResolved: false });
    expect(warning()?.textContent).toContain("could not be read");
  });

  it("does not warn for metres, stated or the project's own", () => {
    render(FULL, { name: "EPSG:3763", mapUnit: "METRE", mapUnitScale: 1, mapUnitResolved: true }, 0.001);
    expect(warning()).toBeNull();
    render(FULL, { name: "EPSG:3763" });
    expect(warning()).toBeNull();
  });

  it("does not warn without a map conversion: there are no coordinates to misread", () => {
    render(undefined, { name: "EPSG:3763", mapUnit: "FOOT", mapUnitScale: 0.3048, mapUnitResolved: true });
    expect(warning()).toBeNull();
  });
});
