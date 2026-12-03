/**
 * The photographs an E57 carries beside its scans (`images2D`), and where they
 * were taken.
 *
 * `@ifc-lite/pointcloud` reads only `data3D`, so this reads the rest of the same
 * XML: a small tree builder (a worker has no `DOMParser`), each image's pose and
 * picture, and the scanner position it belongs to. The pictures themselves stay
 * in the file until one is opened; `readE57Image` then reads that one blob.
 *
 * Two things the standard says and exporters do not all do:
 *
 * - **An image's pose is meant to be in the file's frame.** Some exporters write
 *   it in its scan's frame instead — every camera a few centimetres from (0,0,0),
 *   whichever station took it. `photoFrame` tells the two apart per file: the
 *   reading that puts the cameras nearer their scanners wins.
 * - **A spherical image's columns.** Checked against two scanners' files (point
 *   colours against panorama pixels; intensity against brightness): the middle
 *   column looks along +y of the image's own frame and azimuth falls to the
 *   right, `π/2 + (width/2 − c)·pixelWidth` from +x towards +y; row `r` looks
 *   at elevation `(height/2 − r)·pixelHeight`. Anchored at the middle, not the
 *   first column: the two agree for a full 360° image, but a partial one (a
 *   120° or 240° band) anchored at its first column is turned by half of what
 *   it lacks. See `sphericalDirection`.
 *
 * Pinhole photographs are shown as photographs, not stitched: the files seen so
 * far record the camera relative to a scanner head whose turn is only written
 * in the image's name.
 */

export type Triple = [number, number, number];
/** Unit quaternion, `[w, x, y, z]`. */
export type Quaternion = [number, number, number, number];

export type E57ImageBlob = {
  /** Physical offset of the blob's binary section, as the XML gives it. */
  offset: number;
  /** Bytes of picture, not counting the section header. */
  length: number;
  mime: "image/jpeg" | "image/png";
  /** The file's page size; every offset is measured with it. */
  pageSize: number;
};

export type E57PhotoKind = "spherical" | "pinhole" | "cylindrical" | "visual";

export type E57Photo = {
  guid: string;
  name: string;
  scanGuid: string | null;
  kind: E57PhotoKind;
  /** Camera position, file frame (Z up). */
  position: Triple;
  /** Camera orientation, file frame: image frame → file frame. */
  rotation: Quaternion;
  image: E57ImageBlob;
  width: number;
  height: number;
  /** Radians for spherical and cylindrical images, metres for pinhole. */
  pixelWidth: number;
  pixelHeight: number;
};

/** One place photographs were taken from — what a marker in the scene stands for. */
export type PanoramaStation = {
  id: string;
  /** Empty for a group of photographs, which has no name of its own. */
  name: string;
  /** Scene frame (Y up), relative to the cloud's decoded origin. */
  position: Triple;
  /** One 360° panorama, or the separate photographs a camera took there. */
  photos: PanoramaPhoto[];
};

export type PanoramaPhoto = {
  name: string;
  /** `spherical` is wrapped round the viewer; anything else is shown flat. */
  kind: "spherical" | "flat";
  rotation: Quaternion;
  image: E57ImageBlob;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
};

const MAX_IMAGE_BYTES = 512 * 1024 * 1024;

// ---------------------------------------------------------------------------
// A minimal XML tree, enough for E57's element-only metadata.

type XmlNode = { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string };

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decodeEntities = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const value = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : whole;
    }
    return ENTITIES[code] ?? whole;
  });

function parseXml(xml: string): XmlNode | null {
  const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>|[^<]+/g;
  const root: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  for (const match of xml.matchAll(tokens)) {
    const token = match[0];
    const top = stack[stack.length - 1];
    if (token[0] !== "<") {
      top.text += decodeEntities(token);
      continue;
    }
    if (token.startsWith("<![CDATA[")) {
      top.text += match[1];
      continue;
    }
    if (token.startsWith("<!") || token.startsWith("<?")) continue;
    if (token.startsWith("</")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const nameMatch = /^<\s*([\w:.-]+)/.exec(token);
    if (!nameMatch) continue;
    const attrs: Record<string, string> = {};
    for (const attr of token.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
      attrs[attr[1].replace(/^.*:/, "")] = decodeEntities(attr[3] ?? attr[4] ?? "");
    }
    const node: XmlNode = { name: nameMatch[1].replace(/^.*:/, ""), attrs, children: [], text: "" };
    top.children.push(node);
    if (!token.endsWith("/>")) stack.push(node);
  }
  return root.children.find((node) => node.name === "e57Root") ?? null;
}

const child = (node: XmlNode | undefined, name: string) => node?.children.find((c) => c.name === name);

/** E57 writes a zero as an empty element: `<x type="Float"/>`. */
function number(node: XmlNode | undefined, fallback = 0): number {
  if (!node) return fallback;
  const text = node.text.trim();
  if (text === "") return 0;
  const value = Number(text);
  return Number.isFinite(value) ? value : fallback;
}

function readPose(node: XmlNode | undefined): { rotation: Quaternion; translation: Triple } {
  const pose = child(node, "pose");
  const rotation = child(pose, "rotation");
  const translation = child(pose, "translation");
  let q: Quaternion = rotation
    ? [number(child(rotation, "w"), 1), number(child(rotation, "x")), number(child(rotation, "y")), number(child(rotation, "z"))]
    : [1, 0, 0, 0];
  const norm = Math.hypot(...q);
  q = norm > 1e-9 ? (q.map((v) => v / norm) as Quaternion) : [1, 0, 0, 0];
  const t: Triple = translation
    ? [number(child(translation, "x")), number(child(translation, "y")), number(child(translation, "z"))]
    : [0, 0, 0];
  return { rotation: q, translation: t };
}

// ---------------------------------------------------------------------------
// Rotations.

export function rotate(q: Quaternion, v: Triple): Triple {
  const [w, x, y, z] = q;
  // v' = v + 2w(u×v) + 2u×(u×v), u = (x, y, z)
  const cx = y * v[2] - z * v[1];
  const cy = z * v[0] - x * v[2];
  const cz = x * v[1] - y * v[0];
  return [
    v[0] + 2 * (w * cx + y * cz - z * cy),
    v[1] + 2 * (w * cy + z * cx - x * cz),
    v[2] + 2 * (w * cz + x * cy - y * cx),
  ];
}

function multiply(a: Quaternion, b: Quaternion): Quaternion {
  const [aw, ax, ay, az] = a;
  const [bw, bx, by, bz] = b;
  return [
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
  ];
}

/**
 * The direction, in the image's own frame, that a spherical image's pixel
 * `(column, row)` looks along. Columns and rows may be fractional.
 */
export function sphericalDirection(
  photo: Pick<PanoramaPhoto, "width" | "height" | "pixelWidth" | "pixelHeight">,
  column: number,
  row: number,
): Triple {
  const azimuth = Math.PI / 2 + (photo.width / 2 - column) * photo.pixelWidth;
  const elevation = (photo.height / 2 - row) * photo.pixelHeight;
  return [
    Math.cos(elevation) * Math.cos(azimuth),
    Math.cos(elevation) * Math.sin(azimuth),
    Math.sin(elevation),
  ];
}

// ---------------------------------------------------------------------------

const REPRESENTATIONS: [string, E57PhotoKind][] = [
  ["sphericalRepresentation", "spherical"],
  ["pinholeRepresentation", "pinhole"],
  ["cylindricalRepresentation", "cylindrical"],
  ["visualReferenceRepresentation", "visual"],
];

type RawPhoto = E57Photo & { translation: Triple };

/** Every photograph in the file, in the file's order. Never throws on odd content: a photo it cannot read is left out. */
export function parseE57Photos(xml: string, pageSize: number): E57Photo[] {
  const root = parseXml(xml);
  if (!root) return [];

  const scans = new Map<string, { rotation: Quaternion; translation: Triple }>();
  for (const scan of child(root, "data3D")?.children ?? []) {
    const guid = child(scan, "guid")?.text.trim();
    if (guid) scans.set(guid, readPose(scan));
  }

  const raw: RawPhoto[] = [];
  for (const node of child(root, "images2D")?.children ?? []) {
    const found = REPRESENTATIONS.map(([tag, kind]) => ({ rep: child(node, tag), kind })).find(({ rep }) => rep);
    if (!found?.rep) continue;
    const { rep, kind } = found;
    const blobNode = child(rep, "jpegImage") ?? child(rep, "pngImage");
    const offset = Number(blobNode?.attrs.fileOffset);
    const length = Number(blobNode?.attrs.length);
    if (!blobNode || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length <= 0) continue;
    const width = number(child(rep, "imageWidth"));
    const height = number(child(rep, "imageHeight"));
    if (!(width > 0 && height > 0)) continue;
    const pose = readPose(node);
    raw.push({
      guid: child(node, "guid")?.text.trim() ?? `image-${raw.length}`,
      name: child(node, "name")?.text.trim() || `Image ${raw.length + 1}`,
      scanGuid: child(node, "associatedData3DGuid")?.text.trim() || null,
      kind,
      position: pose.translation,
      translation: pose.translation,
      rotation: pose.rotation,
      image: { offset, length, mime: blobNode.name === "pngImage" ? "image/png" : "image/jpeg", pageSize },
      width,
      height,
      pixelWidth: number(child(rep, "pixelWidth")),
      pixelHeight: number(child(rep, "pixelHeight")),
    });
  }

  const relative = photoFrame(raw, scans) === "scan";
  return raw.map(({ translation, ...photo }) => {
    const scan = relative && photo.scanGuid ? scans.get(photo.scanGuid) : undefined;
    if (!scan) return photo;
    const turned = rotate(scan.rotation, translation);
    return {
      ...photo,
      position: [turned[0] + scan.translation[0], turned[1] + scan.translation[1], turned[2] + scan.translation[2]],
      rotation: multiply(scan.rotation, photo.rotation),
    };
  });
}

/**
 * Whether this file's image poses are in the file's frame (as the standard
 * says) or in their scan's. A camera sits on or beside its scanner, so the
 * reading that puts the cameras nearer their scanners is the file's.
 */
function photoFrame(
  photos: RawPhoto[],
  scans: Map<string, { rotation: Quaternion; translation: Triple }>,
): "file" | "scan" {
  let asFile = 0;
  let asScan = 0;
  let linked = 0;
  for (const photo of photos) {
    const scan = photo.scanGuid ? scans.get(photo.scanGuid) : undefined;
    if (!scan) continue;
    linked += 1;
    const [x, y, z] = photo.translation;
    asFile += Math.hypot(x - scan.translation[0], y - scan.translation[1], z - scan.translation[2]);
    asScan += Math.hypot(x, y, z);
  }
  return linked > 0 && asScan < asFile ? "scan" : "file";
}

/**
 * The places photographs were taken from, positioned like the decoded points:
 * relative to `origin` and in the scene's Y-up frame (`(x, z, −y)`).
 *
 * A spherical image is a place of its own. Other photographs are grouped by
 * the scan they belong to — a camera on a scanner takes dozens per station.
 */
export function panoramaStations(photos: E57Photo[], origin: Triple): PanoramaStation[] {
  const stations: (Omit<PanoramaStation, "position"> & { sum: Triple })[] = [];
  const byScan = new Map<string, (typeof stations)[number]>();

  for (const photo of photos) {
    const entry: PanoramaPhoto = {
      name: photo.name,
      kind: photo.kind === "spherical" && photo.pixelWidth > 0 && photo.pixelHeight > 0 ? "spherical" : "flat",
      rotation: photo.rotation,
      image: photo.image,
      width: photo.width,
      height: photo.height,
      pixelWidth: photo.pixelWidth,
      pixelHeight: photo.pixelHeight,
    };
    const key = entry.kind === "flat" ? photo.scanGuid ?? photo.guid : null;
    const existing = key ? byScan.get(key) : undefined;
    if (existing) {
      existing.photos.push(entry);
      existing.sum = [existing.sum[0] + photo.position[0], existing.sum[1] + photo.position[1], existing.sum[2] + photo.position[2]];
      continue;
    }
    const station = { id: photo.guid, name: photo.name, photos: [entry], sum: [...photo.position] as Triple };
    stations.push(station);
    if (key) byScan.set(key, station);
  }

  return stations.map(({ sum, ...station }) => {
    const n = station.photos.length;
    const [x, y, z] = [sum[0] / n - origin[0], sum[1] / n - origin[1], sum[2] / n - origin[2]];
    return {
      ...station,
      // A group's photo names describe one shot each; the UI numbers the place instead.
      name: n > 1 ? "" : station.name,
      position: [x, z, -y],
    };
  });
}

/** One photograph's bytes, read from its binary section with the page checksums left out. */
export async function readE57Image(file: Blob, image: E57ImageBlob, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  const { pageSize, offset, length } = image;
  if (!Number.isSafeInteger(pageSize) || pageSize < 52) throw new Error("E57: invalid page size.");
  if (length <= 0 || length > MAX_IMAGE_BYTES) throw new Error("E57: the picture is too large to open.");
  const payload = pageSize - 4;
  const toLogical = (physical: number) => Math.floor(physical / pageSize) * payload + (physical % pageSize);
  const toPhysical = (logical: number) => Math.floor(logical / payload) * pageSize + (logical % payload);
  // A blob section starts with 16 bytes: section id, reserved, section length.
  const first = toLogical(offset) + 16;
  const start = toPhysical(first);
  const end = toPhysical(first + length - 1) + 1;
  if (start < 48 || end > file.size) throw new Error("E57: the picture runs past the end of the file.");

  const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
  signal?.throwIfAborted();
  const out = new Uint8Array(length);
  for (let source = 0, target = 0; target < length;) {
    const take = Math.min(payload - ((start + source) % pageSize), length - target);
    out.set(bytes.subarray(source, source + take), target);
    target += take;
    source += take + 4;
  }
  return new Blob([out], { type: image.mime });
}
