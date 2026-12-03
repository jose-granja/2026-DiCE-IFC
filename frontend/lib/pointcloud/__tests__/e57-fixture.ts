/** Small synthetic E57s: real paged bytes, two optional pose components. */
type Triple = [number, number, number];
export type Scan = {
  points: Triple[];
  translation?: Triple;
  rotation?: [number, number, number, number];
  /**
   * Bit-packed cartesian instead of doubles: ScaledInteger of `bits` bits at
   * `scale` metres, plus an 11-bit `rowIndex` nothing reads. Written as libE57
   * does — each field one continuous bitstream, cut into `packets` packets by
   * bytes, not records — so a record's bits run on into the next packet.
   */
  packed?: { bits: number; scale: number; packets: number };
  /** 0–255 per channel, as 8-bit Integers. `packed` only. */
  colours?: Triple[];
  /** 0–1, as a 15-bit ScaledInteger. `packed` only. */
  intensities?: number[];
  /** `cartesianInvalidState` (0–2) per point. `packed` only. */
  invalid?: number[];
};

type Field = { xml: string; stream: Uint8Array };

/** Unsigned values of `bits` bits each, least significant bit first, as E57 packs them. */
function bitpack(values: number[], bits: number) {
  const out = new Uint8Array(Math.ceil((values.length * bits) / 8));
  let at = 0;
  for (const value of values) {
    for (let bit = 0; bit < bits; bit += 1, at += 1) {
      if (Math.floor(value / 2 ** bit) % 2) out[at >>> 3] |= 1 << (at & 7);
    }
  }
  return out;
}

function fields(scan: Scan): Field[] {
  const { points, packed } = scan;
  const axes = ["cartesianX", "cartesianY", "cartesianZ"];
  if (!packed) {
    return axes.map((name, axis) => {
      const stream = new Uint8Array(points.length * 8);
      points.forEach((point, index) => new DataView(stream.buffer).setFloat64(index * 8, point[axis], true));
      return { xml: `<${name} type="Float" precision="double"/>`, stream };
    });
  }
  const min = -(2 ** (packed.bits - 1));
  const max = 2 ** (packed.bits - 1) - 1;
  const integer = (name: string, minimum: number, maximum: number, stored: number[], bits: number): Field => ({
    xml: `<${name} type="Integer" minimum="${minimum}" maximum="${maximum}"/>`,
    stream: bitpack(stored, bits),
  });
  const result: Field[] = axes.map((name, axis) => ({
    xml: `<${name} type="ScaledInteger" minimum="${min}" maximum="${max}" scale="${packed.scale}" offset="0"/>`,
    stream: bitpack(points.map((point) => Math.round(point[axis] / packed.scale) - min), packed.bits),
  }));
  if (scan.intensities) {
    result.push({
      xml: `<intensity type="ScaledInteger" minimum="0" maximum="32767" scale="${1 / 32767}" offset="0"/>`,
      stream: bitpack(scan.intensities.map((value) => Math.round(value * 32767)), 15),
    });
  }
  if (scan.colours) {
    ["colorRed", "colorGreen", "colorBlue"].forEach((name, channel) => {
      result.push(integer(name, 0, 255, scan.colours!.map((colour) => colour[channel]), 8));
    });
  }
  result.push(integer("rowIndex", 0, 2047, points.map((_, index) => index % 2048), 11));
  if (scan.invalid) result.push(integer("cartesianInvalidState", 0, 2, scan.invalid, 2));
  return result;
}

/** DataPackets: every stream cut into `count` byte ranges, one per packet, like libE57's writer. */
function packets(streams: Uint8Array[], count: number) {
  const chunks = streams.map((stream) => Math.ceil(stream.length / count));
  const result: Uint8Array[] = [];
  for (let packet = 0; packet < count; packet += 1) {
    const parts = streams.map((stream, i) => stream.subarray(packet * chunks[i], (packet + 1) * chunks[i]));
    const payload = parts.reduce((sum, part) => sum + part.length, 0);
    const length = Math.ceil((6 + streams.length * 2 + payload) / 4) * 4;
    if (length > 65536) throw new Error("Fixture packet too large");
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    view.setUint8(0, 1);
    view.setUint16(2, length - 1, true);
    view.setUint16(4, streams.length, true);
    let at = 6 + streams.length * 2;
    parts.forEach((part, i) => {
      view.setUint16(6 + i * 2, part.length, true);
      bytes.set(part, at);
      at += part.length;
    });
    result.push(bytes);
  }
  return result;
}

export type FixtureImage = {
  name: string;
  /** Index into `scans` of the scan it belongs to. */
  scan?: number;
  kind: "spherical" | "pinhole";
  bytes: Uint8Array;
  translation?: Triple;
  rotation?: [number, number, number, number];
  width?: number;
  height?: number;
};

export function e57Fixture(
  scans: Scan[],
  options: { xmlFirst?: boolean; description?: string; images?: FixtureImage[] } = {},
): Uint8Array<ArrayBuffer> {
  const pageSize = 1024;
  const payload = pageSize - 4;
  const physical = (logical: number) => Math.floor(logical / payload) * pageSize + logical % payload;
  const layouts = scans.map((scan) => {
    const scanFields = fields(scan);
    return { fields: scanFields, packets: packets(scanFields.map((field) => field.stream), scan.packed?.packets ?? 1) };
  });
  // Reserve room for metadata before data when exercising that legal layout.
  let cursor = options.xmlFirst ? payload * 8 : 48;
  const offsets = layouts.map((layout) => {
    const offset = cursor;
    cursor += 32 + layout.packets.reduce((sum, packet) => sum + packet.length, 0);
    return offset;
  });
  const images = options.images ?? [];
  const imageOffsets = images.map(({ bytes }) => {
    const offset = cursor;
    cursor += 16 + bytes.length;
    return offset;
  });
  const floats = (names: string[], values: number[]) => names.map((name, i) => `<${name} type="Float">${values[i]}</${name}>`).join("");
  const xml = new TextEncoder().encode(`<?xml version="1.0"?>
    <e57Root type="Structure" xmlns="http://www.astm.org/COMMIT/E57/2010-e57-v1.0">
    <description type="String"><![CDATA[${options.description ?? "Synthetic survey fixture"}]]></description>
    <coordinateMetadata type="String"/>
    <data3D type="Vector" allowHeterogeneousChildren="1">${scans.map((scan, index) => `
      <vectorChild type="Structure"><guid type="String">scan-${index}</guid>
        ${scan.translation || scan.rotation ? `<pose type="Structure">
          ${scan.rotation ? `<rotation type="Structure">${floats(["w", "x", "y", "z"], scan.rotation)}</rotation>` : ""}
          ${scan.translation ? `<translation type="Structure">${floats(["x", "y", "z"], scan.translation)}</translation>` : ""}
        </pose>` : ""}
        <points type="CompressedVector" fileOffset="${physical(offsets[index])}" recordCount="${scan.points.length}">
          <prototype type="Structure">
            ${layouts[index].fields.map((field) => field.xml).join("\n            ")}
          </prototype><codecs type="Vector" allowHeterogeneousChildren="1"/>
        </points>
      </vectorChild>`).join("")}
    </data3D>
    <images2D type="Vector" allowHeterogeneousChildren="1">${images.map((image, index) => `
      <vectorChild type="Structure"><guid type="String">image-${index}</guid>
        <name type="String"><![CDATA[${image.name}]]></name>
        ${image.scan === undefined ? "" : `<associatedData3DGuid type="String">scan-${image.scan}</associatedData3DGuid>`}
        <pose type="Structure">
          <rotation type="Structure">${floats(["w", "x", "y", "z"], image.rotation ?? [1, 0, 0, 0])}</rotation>
          <translation type="Structure">${floats(["x", "y", "z"], image.translation ?? [0, 0, 0])}</translation>
        </pose>
        <${image.kind}Representation type="Structure">
          <jpegImage type="Blob" fileOffset="${physical(imageOffsets[index])}" length="${image.bytes.length}"/>
          <imageWidth type="Integer">${image.width ?? 8}</imageWidth>
          <imageHeight type="Integer">${image.height ?? 4}</imageHeight>
          <pixelWidth type="Float">${image.kind === "spherical" ? (2 * Math.PI) / (image.width ?? 8) : 0.000006}</pixelWidth>
          <pixelHeight type="Float">${image.kind === "spherical" ? Math.PI / (image.height ?? 4) : 0.000006}</pixelHeight>
          ${image.kind === "pinhole" ? '<focalLength type="Float">0.01</focalLength>' : ""}
        </${image.kind}Representation>
      </vectorChild>`).join("")}
    </images2D></e57Root>`);
  const xmlOffset = options.xmlFirst ? 48 : cursor;
  if (options.xmlFirst && xmlOffset + xml.length > offsets[0]) throw new Error("Fixture XML too large");
  const logical = new Uint8Array(Math.max(cursor, xmlOffset + xml.length));
  const view = new DataView(logical.buffer);
  logical.set(new TextEncoder().encode("ASTM-E57"));
  view.setUint32(8, 1, true);
  const physicalSize = Math.ceil(logical.length / payload) * pageSize;
  view.setBigUint64(16, BigInt(physicalSize), true);
  view.setBigUint64(24, BigInt(physical(xmlOffset)), true);
  view.setBigUint64(32, BigInt(xml.length), true);
  view.setBigUint64(40, BigInt(pageSize), true);
  logical.set(xml, xmlOffset);

  images.forEach(({ bytes }, index) => {
    const section = imageOffsets[index];
    view.setUint8(section, 0);
    view.setBigUint64(section + 8, BigInt(16 + bytes.length), true);
    logical.set(bytes, section + 16);
  });

  layouts.forEach((layout, scanIndex) => {
    const section = offsets[scanIndex];
    let at = section + 32;
    view.setUint8(section, 1);
    view.setBigUint64(section + 16, BigInt(physical(at)), true);
    for (const packet of layout.packets) {
      logical.set(packet, at);
      at += packet.length;
    }
    view.setBigUint64(section + 8, BigInt(at - section), true);
  });

  const bytes = new Uint8Array(physicalSize);
  for (let page = 0, from = 0; page < physicalSize; page += pageSize, from += payload) {
    bytes.set(logical.subarray(from, from + payload), page);
    new DataView(bytes.buffer).setUint32(page + payload, crc32c(bytes.subarray(page, page + payload)));
  }
  return bytes;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit += 1) byte = (byte >>> 1) ^ ((byte & 1) ? 0x82f63b78 : 0);
  return byte;
});
export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
