/**
 * Writing the envelope out: an IFC 4.3 file or a GLB, one object per element,
 * carrying nothing about the element but its IFC class — and both
 * georeferenced, when the model is.
 *
 * Both take the envelope as the renderer draws it (`getEnvelopeGeometry`):
 * triangles in one model's render frame, Y-up metres, without its RTC shift.
 *
 * - **IFC** (`IFC4X3_ADD2`): the shift is added back and the axes turned to
 *   IFC's Z-up (render = (x, z, −y), so IFC = (x, −z, y)), so the envelope
 *   lands on the source model's own coordinates, in metres. Each element is an
 *   instance of its own class (an `IfcWall` stays an `IfcWall`) with a
 *   triangulated face set and no other attribute; a class this table does not
 *   know (a spatial element, a feature) becomes an `IfcBuildingElementProxy`
 *   whose `ObjectType` names it. `*StandardCase` classes become their parent.
 *   Georeferencing is LoGeoRef 50: an `IfcMapConversion` from the model
 *   context to an `IfcProjectedCRS`, with the site's latitude and longitude
 *   too when known.
 * - **GLB**: the render frame as it is (glTF is Y-up metres too), so float32
 *   positions stay precise and any viewer shows it at the origin. glTF has no
 *   place for a CRS, so the scene's `extras` carry the matrices: `ifcMatrix`
 *   to the IFC file's coordinates, and `georeference.matrix` to the CRS's
 *   easting, northing and height. Each element is a node named by its class,
 *   with `extras.ifcClass`.
 */

import * as THREE from "three";

import type { ProjectedCrsView, Vec3 } from "@/lib/ifc/types";

export type EnvelopeElement = {
  /** The element's IFC class, as the engine names it (`IfcWall`), or "" if unknown. */
  ifcClass: string;
  /** Linear RGBA, 0–1: the colour it is drawn in. */
  colour: [number, number, number, number];
  /** Three vertices per triangle, render frame (Y-up metres, RTC-shifted). */
  positions: Float64Array;
};

/**
 * IFC 4.3 element classes by how many attributes they take (from the
 * engine's IFC4X3 schema registry). After `GlobalId` every one is optional, so
 * an instance is its GlobalId, a placement and a shape, and `$` for the rest.
 * Features (openings, projections, surface features) and virtual elements are
 * left out: they are not things the envelope is made of.
 */
const IFC43_ELEMENT_ATTRIBUTES: Record<number, string> = {
  8: "Borehole BuiltElement CivilElement DeepFoundation DistributionControlElement DistributionElement DistributionFlowElement EarthworksElement EnergyConversionDevice FlowController FlowFitting FlowMovingDevice FlowSegment FlowStorageDevice FlowTerminal FlowTreatmentDevice FurnishingElement Geomodel Geoslice",
  9: "Actuator AirTerminal AirTerminalBox AirToAirHeatRecovery Alarm AudioVisualAppliance Beam Bearing Boiler BuildingElementPart BuildingElementProxy Burner CableCarrierFitting CableCarrierSegment CableFitting CableSegment CaissonFoundation Chiller Chimney Coil Column CommunicationsAppliance Compressor Condenser Controller ConveyorSegment CooledBeam CoolingTower Course Covering CurtainWall Damper DiscreteAccessory DistributionBoard DistributionChamberElement DuctFitting DuctSegment DuctSilencer EarthworksCut EarthworksFill ElectricAppliance ElectricDistributionBoard ElectricFlowStorageDevice ElectricFlowTreatmentDevice ElectricGenerator ElectricMotor ElectricTimeControl Engine EvaporativeCooler Evaporator Fan Fastener Filter FireSuppressionTerminal FlowInstrument FlowMeter Footing Furniture GeographicElement GeotechnicalStratum HeatExchanger Humidifier ImpactProtectionDevice Interceptor JunctionBox Kerb Lamp LightFixture LiquidTerminal MedicalDevice Member MobileTelecommunicationsAppliance MooringDevice MotorConnection NavigationElement Outlet Pavement PipeFitting PipeSegment Plate ProtectiveDevice ProtectiveDeviceTrippingUnit Pump Rail Railing Ramp RampFlight ReinforcedSoil Roof SanitaryTerminal Sensor ShadingDevice Sign Signal Slab SolarDevice SpaceHeater StackTerminal Stair SwitchingDevice SystemFurnitureElement Tank TrackElement Transformer TransportElement TubeBundle UnitaryControlElement UnitaryEquipment Valve Vehicle VibrationDamper VibrationIsolator Wall WasteTerminal",
  10: "ElementAssembly Pile TendonAnchor TendonConduit",
  11: "MechanicalFastener",
  13: "Door StairFlight Window",
  14: "ReinforcingBar",
  17: "Tendon",
  18: "ReinforcingMesh",
};

/** Upper-case STEP name → [IFC name, attribute count]. */
const IFC43_ELEMENTS = new Map<string, [string, number]>();
for (const [count, names] of Object.entries(IFC43_ELEMENT_ATTRIBUTES)) {
  for (const name of names.split(" ")) IFC43_ELEMENTS.set(`IFC${name.toUpperCase()}`, [`Ifc${name}`, Number(count)]);
}

/** The IFC 4.3 entity to write for an element of `ifcClass` (from any schema). */
export function ifcEntityFor(ifcClass: string): { entity: string; attributes: number; objectType?: string } {
  const key = ifcClass.replaceAll("_", "").toUpperCase().replace(/(STANDARDCASE|ELEMENTEDCASE)$/, "");
  const known = IFC43_ELEMENTS.get(key);
  if (known) return { entity: known[0], attributes: known[1] };
  return { entity: "IfcBuildingElementProxy", attributes: 9, objectType: ifcClass || "Unknown" };
}

/**
 * Where the envelope is on the map, for the frame both files are written in:
 * IFC's own coordinates in metres.
 */
export type EnvelopeGeoreference = {
  crs: ProjectedCrsView;
  eastings: number;
  northings: number;
  orthogonalHeight: number;
  xAxisAbscissa: number;
  xAxisOrdinate: number;
  /** File metres → map metres: a grid scale, the project unit already taken out. */
  scale: number;
  /** `IfcSite.RefLatitude` / `RefLongitude` (decimal degrees) and `RefElevation` (metres). */
  site?: { latitude: number; longitude: number; elevation?: number };
  /** The model context's `TrueNorth`: true north as a plan direction (x, y) in the model's own axes. */
  trueNorth?: [number, number];
};

/** Column-major 4 × 4 from glTF (render frame, Y-up metres) to the IFC file's coordinates (Z-up metres). */
export function gltfToIfcMatrix(originShift: Vec3): number[] {
  // IFC = (x + s0, −(z + s2), y + s1).
  return [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, originShift[0], -originShift[2], originShift[1], 1];
}

/** Column-major 4 × 4 from glTF (render frame) to the CRS: easting, northing, height in metres. */
export function gltfToMapMatrix(originShift: Vec3, g: EnvelopeGeoreference): number[] {
  const length = Math.hypot(g.xAxisAbscissa, g.xAxisOrdinate) || 1;
  const cos = g.xAxisAbscissa / length, sin = g.xAxisOrdinate / length, k = g.scale;
  // E = E0 + k(X cos − Y sin), N = N0 + k(X sin + Y cos), H = H0 + kZ,
  // with X = x + s0, Y = −(z + s2), Z = y + s1.
  const [s0, s1, s2] = originShift;
  return [
    k * cos, k * sin, 0, 0,
    0, 0, k, 0,
    k * sin, -k * cos, 0, 0,
    g.eastings + k * (cos * s0 + sin * s2),
    g.northings + k * (sin * s0 - cos * s2),
    g.orthogonalHeight + k * s1,
    1,
  ];
}

/** Decimal degrees as an `IfcCompoundPlaneAngleMeasure`: degrees, minutes, seconds, millionths, all one sign. */
export function compoundAngle(degrees: number): string {
  const sign = degrees < 0 ? -1 : 1;
  let micro = Math.round(Math.abs(degrees) * 3600 * 1e6);
  const millionths = micro % 1e6;
  micro = (micro - millionths) / 1e6;
  const seconds = micro % 60;
  micro = (micro - seconds) / 60;
  const minutes = micro % 60;
  const whole = (micro - minutes) / 60;
  return `(${[whole, minutes, seconds, millionths].map((v) => sign * v || 0).join(",")})`;
}

const GUID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";

/** A new IFC GlobalId: a random (version 4) UUID in IFC's 22-character base 64. */
export function newGlobalId(bytes: Uint8Array = crypto.getRandomValues(new Uint8Array(16))): string {
  const b = Uint8Array.from(bytes);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const digits = (value: number, length: number) => {
    let out = "";
    for (let i = 0; i < length; i++) {
      out = GUID_CHARS[value % 64] + out;
      value = Math.floor(value / 64);
    }
    return out;
  };
  let guid = digits(b[0], 2);
  for (let i = 1; i < 16; i += 3) guid += digits((b[i] << 16) + (b[i + 1] << 8) + b[i + 2], 4);
  return guid;
}

/**
 * Shared corners: one point per distinct position (to 0.01 mm), triangles as
 * indices into them, and triangles that collapse to a line or a point left out.
 */
export function indexTriangles(positions: ArrayLike<number>): { points: number[]; indices: number[] } {
  const points: number[] = [];
  const indices: number[] = [];
  const index = new Map<string, number>();
  const corner = (i: number) => {
    const key = `${Math.round(positions[i] * 1e5)},${Math.round(positions[i + 1] * 1e5)},${Math.round(positions[i + 2] * 1e5)}`;
    let n = index.get(key);
    if (n === undefined) {
      n = points.length / 3;
      index.set(key, n);
      points.push(positions[i], positions[i + 1], positions[i + 2]);
    }
    return n;
  };
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const a = corner(i), b = corner(i + 3), c = corner(i + 6);
    if (a !== b && b !== c && c !== a) indices.push(a, b, c);
  }
  return { points, indices };
}

/**
 * A STEP real: always with a decimal point, never `-0`. Coordinates are
 * written to the micrometre; georeferencing (`decimals` = 12) keeps more, as a
 * direction cosine six decimals short turns a point kilometres away by a millimetre.
 */
export function stepReal(value: number, decimals = 6): string {
  if (!Number.isFinite(value)) return "0.";
  const text = String(Number(value.toFixed(decimals)) || 0);
  return /[.eE]/.test(text) ? text.replace(/e([+-])(\d)$/i, "E$10$2") : `${text}.`;
}

/** A STEP string: `'` doubled, `\` doubled, anything outside printable ASCII as `\X2\…\X0\`. */
export function stepString(value: string): string {
  let out = "";
  // A run of characters outside ASCII goes in one \X2\ block, as UTF-16 code units.
  let run = "";
  const flush = () => {
    if (run) out += `\\X2\\${run}\\X0\\`;
    run = "";
  };
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += ch === "'" ? "''" : ch === "\\" ? "\\\\" : ch;
    } else {
      run += code.toString(16).toUpperCase().padStart(4, "0");
    }
  }
  flush();
  return `'${out}'`;
}

/** The envelope as an IFC 4.3 STEP file. `originShift` is the reference model's RTC shift (render frame). */
export function envelopeToIfc(
  elements: EnvelopeElement[],
  originShift: Vec3,
  options: {
    fileName: string;
    projectName: string;
    georeference?: EnvelopeGeoreference | null;
    timestamp?: Date;
    globalId?: () => string;
  },
): string {
  const guid = options.globalId ?? (() => newGlobalId());
  const lines: string[] = [];
  let next = 1;
  const add = (entity: string) => {
    const id = next++;
    lines.push(`#${id}=${entity};`);
    return `#${id}`;
  };

  const origin = add("IFCCARTESIANPOINT((0.,0.,0.))");
  const z = add("IFCDIRECTION((0.,0.,1.))");
  const x = add("IFCDIRECTION((1.,0.,0.))");
  const axes = add(`IFCAXIS2PLACEMENT3D(${origin},${z},${x})`);
  const g = options.georeference;
  const north = g?.trueNorth
    ? add(`IFCDIRECTION((${stepReal(g.trueNorth[0], 12)},${stepReal(g.trueNorth[1], 12)}))`)
    : "$";
  const context = add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${axes},${north})`);
  const body = add(`IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${context},$,.MODEL_VIEW.,$)`);
  const metre = add("IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)");
  const units = add(`IFCUNITASSIGNMENT((${metre}))`);
  const project = add(`IFCPROJECT(${stepString(guid())},$,${stepString(options.projectName)},$,$,$,$,(${context}),${units})`);
  if (g) {
    const text = (value: string | undefined) => (value ? stepString(value) : "$");
    const crs = add(
      `IFCPROJECTEDCRS(${text(g.crs.name)},${text(g.crs.description)},${text(g.crs.geodeticDatum)},` +
        `${text(g.crs.verticalDatum)},${text(g.crs.mapProjection)},${text(g.crs.mapZone)},${metre})`,
    );
    add(
      `IFCMAPCONVERSION(${context},${crs},${stepReal(g.eastings, 12)},${stepReal(g.northings, 12)},${stepReal(g.orthogonalHeight, 12)},` +
        `${stepReal(g.xAxisAbscissa, 12)},${stepReal(g.xAxisOrdinate, 12)},${stepReal(g.scale, 12)})`,
    );
  }
  const sitePlacement = add(`IFCLOCALPLACEMENT($,${axes})`);
  const where = g?.site
    ? `${compoundAngle(g.site.latitude)},${compoundAngle(g.site.longitude)},${g.site.elevation === undefined ? "$" : stepReal(g.site.elevation)}`
    : "$,$,$";
  const site = add(`IFCSITE(${stepString(guid())},$,'Site',$,$,${sitePlacement},$,$,.ELEMENT.,${where},$,$)`);
  const buildingPlacement = add(`IFCLOCALPLACEMENT(${sitePlacement},${axes})`);
  const building = add(`IFCBUILDING(${stepString(guid())},$,'Envelope',$,$,${buildingPlacement},$,$,.ELEMENT.,$,$,$)`);
  add(`IFCRELAGGREGATES(${stepString(guid())},$,$,$,${project},(${site}))`);
  add(`IFCRELAGGREGATES(${stepString(guid())},$,$,$,${site},(${building}))`);
  const elementPlacement = add(`IFCLOCALPLACEMENT(${buildingPlacement},${axes})`);

  const contained: string[] = [];
  for (const element of elements) {
    // Render (x, y, z) + shift → IFC (x, −z, y).
    const ifc = new Float64Array(element.positions.length);
    for (let i = 0; i < ifc.length; i += 3) {
      ifc[i] = element.positions[i] + originShift[0];
      ifc[i + 1] = -(element.positions[i + 2] + originShift[2]);
      ifc[i + 2] = element.positions[i + 1] + originShift[1];
    }
    const { points, indices } = indexTriangles(ifc);
    if (indices.length === 0) continue;
    const coords: string[] = [];
    for (let i = 0; i < points.length; i += 3) {
      coords.push(`(${stepReal(points[i])},${stepReal(points[i + 1])},${stepReal(points[i + 2])})`);
    }
    const faces: string[] = [];
    for (let i = 0; i < indices.length; i += 3) faces.push(`(${indices[i] + 1},${indices[i + 1] + 1},${indices[i + 2] + 1})`);
    const list = add(`IFCCARTESIANPOINTLIST3D((${coords.join(",")}),$)`);
    const faceSet = add(`IFCTRIANGULATEDFACESET(${list},$,.F.,(${faces.join(",")}),$)`);
    const shape = add(`IFCSHAPEREPRESENTATION(${body},'Body','Tessellation',(${faceSet}))`);
    const product = add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${shape}))`);
    const { entity, attributes, objectType } = ifcEntityFor(element.ifcClass);
    const values = [
      stepString(guid()),
      "$",
      "$",
      "$",
      objectType ? stepString(objectType) : "$",
      elementPlacement,
      product,
      ...Array.from({ length: attributes - 7 }, () => "$"),
    ];
    contained.push(add(`${entity.toUpperCase()}(${values.join(",")})`));
  }
  if (contained.length > 0) {
    add(`IFCRELCONTAINEDINSPATIALSTRUCTURE(${stepString(guid())},$,$,$,(${contained.join(",")}),${building})`);
  }

  const stamp = (options.timestamp ?? new Date()).toISOString().slice(0, 19);
  return [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');",
    `FILE_NAME(${stepString(options.fileName)},'${stamp}',(''),(''),'DiCE-IFC','DiCE-IFC - Envelope','');`,
    "FILE_SCHEMA(('IFC4X3_ADD2'));",
    "ENDSEC;",
    "DATA;",
    ...lines,
    "ENDSEC;",
    "END-ISO-10303-21;",
    "",
  ].join("\n");
}

/** The envelope as a binary glTF. */
export async function envelopeToGlb(
  elements: EnvelopeElement[],
  originShift: Vec3,
  name: string,
  georeference?: EnvelopeGeoreference | null,
): Promise<ArrayBuffer> {
  const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
  const scene = new THREE.Scene();
  scene.name = name;
  // Not element metadata: where these coordinates are. glTF has no CRS of its
  // own, so the matrices travel in the scene's extras (column-major, as glTF's own).
  scene.userData = {
    ifcMatrix: gltfToIfcMatrix(originShift),
    ...(georeference
      ? {
          georeference: {
            crs: georeference.crs.name,
            ...(georeference.crs.verticalDatum ? { verticalDatum: georeference.crs.verticalDatum } : {}),
            axes: "easting, northing, height (metres)",
            matrix: gltfToMapMatrix(originShift, georeference),
          },
        }
      : {}),
  };
  const materials = new Map<string, THREE.MeshStandardMaterial>();
  const disposables: Array<{ dispose(): void }> = [];

  for (const element of elements) {
    if (element.positions.length < 9) continue;
    const [r, g, b, a] = element.colour;
    const key = `${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)},${a.toFixed(3)}`;
    let material = materials.get(key);
    if (!material) {
      material = new THREE.MeshStandardMaterial({
        color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace),
        roughness: 0.9,
        metalness: 0,
        // IFC winding is unreliable: both sides, as the viewer draws it.
        side: THREE.DoubleSide,
        transparent: a < 0.99,
        opacity: a,
      });
      materials.set(key, material);
      disposables.push(material);
    }
    // Unshared corners and face normals: flat faces, as the viewer shades them.
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(element.positions), 3));
    geometry.computeVertexNormals();
    disposables.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    const ifcClass = element.ifcClass || "Unknown";
    mesh.name = ifcClass;
    mesh.userData = { ifcClass };
    scene.add(mesh);
  }

  try {
    const result = await new GLTFExporter().parseAsync(scene, { binary: true });
    return result as ArrayBuffer;
  } finally {
    for (const d of disposables) d.dispose();
  }
}
