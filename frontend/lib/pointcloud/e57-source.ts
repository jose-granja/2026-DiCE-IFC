/**
 * An `.e57` reader for `@ifc-lite/pointcloud`'s `StreamingPointSource` contract.
 *
 * The package's own source decodes every DataPacket on its own, each bytestream
 * from bit 0. That holds for writers that end every packet on a record boundary,
 * and not for libE57 and the scanners built on it (Leica among them): a
 * bit-packed field's bytestream is one continuous stream, cut into packets
 * wherever the packet fills, so a 30-bit X can start in one packet and finish
 * in the next. Read per packet, everything after the first packet is shifted and
 * the cloud comes out as noise a kilometre wide — or the reader runs past the
 * section looking for records that were already there, and the file does not
 * open at all.
 *
 * So this walks the packets of each scan's CompressedVector section in order and
 * keeps a buffer per bytestream across them. Everything else is the package's:
 * its header and XML parsers, and its conventions for the pose and the origin
 * offset (on the cartesian for an unposed scan, on the pose's translation for a
 * posed one, both in float64 before narrowing), the stride phased on the
 * file-global record index, and the 0–1 colour and 0–65535 intensity it emits.
 */

import {
  parseE57FileHeader,
  parseE57Xml,
  stripE57PageCrc,
  type DecodedPointChunk,
} from "@ifc-lite/pointcloud";

import type { PointSource, PointSourceInfo } from "./source";

type Triple = readonly [number, number, number];
type Data3DEntry = ReturnType<typeof parseE57Xml>[number];
type PrototypeField = Data3DEntry["prototype"][number];
type Pose = NonNullable<Data3DEntry["pose"]>;

/** Logical bytes read from the file at a time. A packet is at most 64 KiB. */
const WINDOW_BYTES = 4 << 20;
const MAX_XML_BYTES = 16 << 20;
const CARTESIAN_INVALID = 2;

function abortIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

function readU64(view: DataView, at: number) {
  return view.getUint32(at + 4, true) * 0x1_0000_0000 + view.getUint32(at, true);
}

/** Bits a bit-packed field takes per record, as libE57 writes it (zero when the range is one value). */
function bitsPerRecord(field: PrototypeField) {
  const { minimum, maximum } = field;
  if (minimum === undefined || maximum === undefined || !(maximum >= minimum)) {
    throw new Error(`E57: ${field.kind} field "${field.name}" has no valid minimum/maximum.`);
  }
  const bits = maximum === minimum ? 0 : Math.ceil(Math.log2(maximum - minimum + 1));
  if (bits > 53) throw new Error(`E57: field "${field.name}" needs ${bits} bits, more than can be read exactly.`);
  return bits;
}

/**
 * One field's bytestream, read across packets.
 *
 * Float fields are whole little-endian floats; Integer and ScaledInteger fields
 * are `value − minimum` packed least-significant bit first. Either way the
 * stream only makes sense continuous, so bytes from each packet are appended
 * and whatever part of a record is left over waits for the next one.
 */
class Bytestream {
  readonly bits: number;
  private data = new Uint8Array(1 << 16);
  private view = new DataView(this.data.buffer);
  private end = 0;
  private bit = 0;

  constructor(readonly field: PrototypeField) {
    this.bits = field.kind === "Float" ? (field.precision === "single" ? 32 : 64) : bitsPerRecord(field);
  }

  append(bytes: Uint8Array) {
    const consumed = this.bit >>> 3;
    if (consumed > 0) {
      this.data.copyWithin(0, consumed, this.end);
      this.end -= consumed;
      this.bit -= consumed * 8;
    }
    if (this.end + bytes.length > this.data.length) {
      const grown = new Uint8Array(Math.max(this.end + bytes.length, this.data.length * 2));
      grown.set(this.data.subarray(0, this.end));
      this.data = grown;
      this.view = new DataView(grown.buffer);
    }
    this.data.set(bytes, this.end);
    this.end += bytes.length;
  }

  /** Whole records waiting. A zero-bit field never runs out. */
  available() {
    return this.bits === 0 ? Infinity : Math.floor((this.end * 8 - this.bit) / this.bits);
  }

  skip(records: number) {
    this.bit += records * this.bits;
  }

  /** For Float the value itself; otherwise the stored `value − minimum`. */
  read(): number {
    const bits = this.bits;
    if (this.field.kind === "Float") {
      const at = this.bit >>> 3;
      this.bit += bits;
      return bits === 32 ? this.view.getFloat32(at, true) : this.view.getFloat64(at, true);
    }
    let value = 0;
    let got = 0;
    let bit = this.bit;
    const data = this.data;
    while (got < bits) {
      const shift = bit & 7;
      const take = Math.min(8 - shift, bits - got);
      value += ((data[bit >>> 3] >>> shift) & ((1 << take) - 1)) * 2 ** got;
      got += take;
      bit += take;
    }
    this.bit = bit;
    return value;
  }

  reset() {
    this.end = 0;
    this.bit = 0;
  }
}

/** A field turned into the number the viewer wants. */
type Channel = { stream: Bytestream; value: () => number };

const range = (field: PrototypeField) => (field.maximum ?? 0) - (field.minimum ?? 0);

/** Cartesian in metres: Float as stored, Integer as the integer, ScaledInteger scaled. */
function cartesian(stream: Bytestream): Channel {
  const { field } = stream;
  if (field.kind === "Float") return { stream, value: () => stream.read() };
  const minimum = field.minimum ?? 0;
  if (field.kind === "Integer") return { stream, value: () => stream.read() + minimum };
  const scale = field.scale ?? 1;
  const offset = field.offset ?? 0;
  return { stream, value: () => (stream.read() + minimum) * scale + offset };
}

/** 0–1 over the declared range (colour and intensity), as the package normalises them. */
function unit(stream: Bytestream): Channel {
  if (stream.field.kind === "Float") return { stream, value: () => stream.read() };
  const span = range(stream.field);
  const inverse = span > 0 ? 1 / span : 1;
  return { stream, value: () => stream.read() * inverse };
}

/** The value itself, for labels such as classification and the invalid state. */
function integer(stream: Bytestream): Channel {
  const minimum = stream.field.kind === "Float" ? 0 : stream.field.minimum ?? 0;
  return { stream, value: () => stream.read() + minimum };
}

type Scan = {
  /** As declared; the stride phase advances by it even when the file holds fewer. */
  recordCount: number;
  dataStart: number;
  sectionEnd: number;
  prototype: PrototypeField[];
  pose?: Pose;
  /** Prototype index → stream, for the fields this reads. Null for the rest, skipped by length. */
  streams: (Bytestream | null)[];
  x: Channel;
  y: Channel;
  z: Channel;
  rgb: [Channel, Channel, Channel] | null;
  intensity: Channel | null;
  classification: Channel | null;
  invalid: Channel | null;
};

function makeScan(entry: Data3DEntry, dataStart: number, sectionEnd: number): Scan {
  const streams: (Bytestream | null)[] = entry.prototype.map(() => null);
  const open = (name: string) => {
    const index = entry.prototype.findIndex((field) => field.name === name);
    if (index < 0) return null;
    streams[index] ??= new Bytestream(entry.prototype[index]);
    return streams[index];
  };
  const x = open("cartesianX");
  const y = open("cartesianY");
  const z = open("cartesianZ");
  if (!x || !y || !z) throw new Error("E57: a scan without cartesianX/Y/Z (spherical-only scans are not read).");
  const red = open("colorRed");
  const green = open("colorGreen");
  const blue = open("colorBlue");
  const intensity = open("intensity");
  const classification = open("classification");
  const invalid = open("cartesianInvalidState");
  return {
    recordCount: entry.recordCount,
    dataStart,
    sectionEnd,
    prototype: entry.prototype,
    pose: entry.pose,
    streams,
    x: cartesian(x),
    y: cartesian(y),
    z: cartesian(z),
    rgb: red && green && blue ? [unit(red), unit(green), unit(blue)] : null,
    intensity: intensity ? unit(intensity) : null,
    classification: classification && classification.field.kind !== "Float" ? integer(classification) : null,
    invalid: invalid && invalid.field.kind !== "Float" ? integer(invalid) : null,
  };
}

/** `global = R·local + T`, with the origin taken off T — never off the rotated points. */
function poseTransform(pose: Pose | undefined, offset: Triple) {
  if (!pose) return null;
  const { w, x, y, z } = pose.rotation;
  return {
    r: [
      1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
      2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
      2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
    ],
    t: [pose.translation.x - offset[0], pose.translation.y - offset[1], pose.translation.z - offset[2]],
  };
}

const clamp01 = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);

export function createE57Source(
  blob: Blob,
  options: { stride?: number; originOffset?: Triple } = {},
): PointSource {
  const stride = Math.max(1, Math.floor(options.stride ?? 1));
  const offset: Triple = options.originOffset ?? [0, 0, 0];

  let pageSize = 1024;
  let scans: Scan[] = [];
  let info: PointSourceInfo | null = null;

  // Cursor.
  let scanIndex = 0;
  /** Records of the current scan read (or skipped) so far. */
  let record = 0;
  /** Declared records of every scan before the current one: the stride's phase. */
  let recordBase = 0;
  /** Next packet's logical offset. */
  let cursor = 0;
  let window: Uint8Array = new Uint8Array(0);
  let windowStart = 0;

  /** Logical bytes `[start, start + length)`, shorter if the file ends first. */
  const readLogical = async (start: number, length: number) => {
    const payload = pageSize - 4;
    const firstPage = Math.floor(start / payload);
    const lastPage = Math.floor((start + length - 1) / payload);
    const physical = new Uint8Array(await blob.slice(firstPage * pageSize, (lastPage + 1) * pageSize).arrayBuffer());
    const logical = physical.length > 0 ? stripE57PageCrc(physical, pageSize) : physical;
    const from = start - firstPage * payload;
    return logical.subarray(Math.min(from, logical.length), Math.min(from + length, logical.length));
  };
  const physicalToLogical = (physical: number) =>
    Math.floor(physical / pageSize) * (pageSize - 4) + (physical % pageSize);

  const startScan = (index: number) => {
    scanIndex = index;
    record = 0;
    const scan = scans[index];
    if (!scan) return;
    cursor = scan.dataStart;
    for (const stream of scan.streams) stream?.reset();
  };

  const finishScan = () => {
    recordBase += scans[scanIndex].recordCount;
    startScan(scanIndex + 1);
  };

  /** Reads the packet at `cursor` into the scan's streams. False when the section has no more. */
  const readPacket = async (scan: Scan, signal?: AbortSignal): Promise<boolean> => {
    for (;;) {
      if (cursor + 4 > scan.sectionEnd) return false;
      const ensure = async (length: number) => {
        if (cursor >= windowStart && cursor + length <= windowStart + window.length) return true;
        const want = Math.min(Math.max(WINDOW_BYTES, length), scan.sectionEnd - cursor);
        window = await readLogical(cursor, want);
        windowStart = cursor;
        abortIfAborted(signal);
        return length <= window.length;
      };
      if (!(await ensure(4))) return false;
      let at = cursor - windowStart;
      let view = new DataView(window.buffer, window.byteOffset, window.byteLength);
      const type = view.getUint8(at);
      const length = view.getUint16(at + 2, true) + 1;
      // A packet that would run past the section is a truncated or damaged file: stop the scan there.
      if (cursor + length > scan.sectionEnd || !(await ensure(length))) return false;
      at = cursor - windowStart;
      view = new DataView(window.buffer, window.byteOffset, window.byteLength);
      cursor += length;
      if (type !== 1) continue; // index and empty packets carry no records

      const count = view.getUint16(at + 4, true);
      if (count !== scan.prototype.length) {
        throw new Error(`E57: a packet with ${count} bytestreams for a prototype of ${scan.prototype.length} fields.`);
      }
      let streamAt = at + 6 + count * 2;
      for (let i = 0; i < count; i += 1) {
        const bytes = view.getUint16(at + 6 + i * 2, true);
        if (streamAt + bytes > at + length) throw new Error("E57: a bytestream runs past its packet.");
        scan.streams[i]?.append(window.subarray(streamAt, streamAt + bytes));
        streamAt += bytes;
      }
      return true;
    }
  };

  return {
    async open(signal) {
      abortIfAborted(signal);
      if (info) return info;
      const header = parseE57FileHeader(new Uint8Array(await blob.slice(0, 48).arrayBuffer()));
      abortIfAborted(signal);
      if (!Number.isSafeInteger(header.pageSize) || header.pageSize < 52) throw new Error("E57: invalid page size.");
      pageSize = header.pageSize;
      if (header.xmlLogicalLength > MAX_XML_BYTES) throw new Error("E57: XML metadata exceeds the size limit.");
      const xmlBytes = await readLogical(header.xmlLogicalOffset, header.xmlLogicalLength);
      abortIfAborted(signal);
      if (xmlBytes.length < header.xmlLogicalLength) throw new Error("E57: XML metadata runs past the end of the file.");
      const entries = parseE57Xml(new TextDecoder().decode(xmlBytes));
      if (entries.length === 0) throw new Error("E57: file contains no Data3D scans");

      const resolved: Scan[] = [];
      for (const entry of entries) {
        // `fileOffset` is the CompressedVector section header (E57 §6.4.2), physical.
        const section = physicalToLogical(entry.binaryFileOffset);
        const head = await readLogical(section, 32);
        abortIfAborted(signal);
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        if (head.length < 32 || view.getUint8(0) !== 1) {
          throw new Error(`E57: no CompressedVector section at offset ${entry.binaryFileOffset}.`);
        }
        const sectionEnd = section + readU64(view, 8);
        const dataStart = physicalToLogical(readU64(view, 16));
        if (dataStart < section + 32 || dataStart > sectionEnd) {
          throw new Error(`E57: the section at offset ${entry.binaryFileOffset} points outside itself.`);
        }
        resolved.push(makeScan(entry, dataStart, sectionEnd));
      }
      scans = resolved;
      recordBase = 0;
      startScan(0);

      const total = scans.reduce((sum, scan) => sum + scan.recordCount, 0);
      info = {
        totalPointCount: Math.ceil(total / stride),
        // Unknown without decoding; `decode.ts` probes a chunk for the origin instead.
        bbox: { min: [0, 0, 0], max: [0, 0, 0] },
        hasColor: scans.some((scan) => scan.rgb),
        hasIntensity: scans.some((scan) => scan.intensity),
        hasClassification: scans.some((scan) => scan.classification),
      };
      return info;
    },

    async next(maxPoints, signal): Promise<DecodedPointChunk | null> {
      abortIfAborted(signal);
      if (!info) throw new Error("open() must be awaited before next().");
      if (!(maxPoints > 0)) throw new Error(`maxPoints must be positive (got ${maxPoints}).`);

      const capacity = Math.min(maxPoints, info.totalPointCount + 1);
      const positions = new Float32Array(capacity * 3);
      const colors = info.hasColor ? new Float32Array(capacity * 3) : undefined;
      const intensities = info.hasIntensity ? new Uint16Array(capacity) : undefined;
      const classifications = info.hasClassification ? new Uint8Array(capacity) : undefined;
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      let count = 0;

      while (count < capacity && scanIndex < scans.length) {
        const scan = scans[scanIndex];
        if (record >= scan.recordCount) {
          finishScan();
          continue;
        }
        const ready = Math.min(
          scan.recordCount - record,
          ...scan.streams.map((stream) => stream?.available() ?? Infinity),
        );
        if (ready === 0) {
          // Records the file declares and does not hold are dropped, as the package does.
          if (!(await readPacket(scan, signal))) finishScan();
          continue;
        }

        const transform = poseTransform(scan.pose, offset);
        // On an unposed scan the cartesian is already the file's frame.
        const shift = transform ? [0, 0, 0] : offset;
        const used = scan.streams.filter((stream): stream is Bytestream => stream !== null);
        const stop = record + ready;
        while (record < stop && count < capacity) {
          const skip = Math.min((stride - ((recordBase + record) % stride)) % stride, stop - record);
          if (skip > 0) {
            for (const stream of used) stream.skip(skip);
            record += skip;
            continue;
          }
          record += 1;
          const lx = scan.x.value() - shift[0];
          const ly = scan.y.value() - shift[1];
          const lz = scan.z.value() - shift[2];
          const rgb = scan.rgb?.map((channel) => channel.value());
          const intensity = scan.intensity?.value();
          const classification = scan.classification?.value();
          const invalid = scan.invalid?.value();
          if (invalid === CARTESIAN_INVALID) continue;

          let px = lx;
          let py = ly;
          let pz = lz;
          if (transform) {
            const { r, t } = transform;
            px = r[0] * lx + r[1] * ly + r[2] * lz + t[0];
            py = r[3] * lx + r[4] * ly + r[5] * lz + t[1];
            pz = r[6] * lx + r[7] * ly + r[8] * lz + t[2];
          }
          const at = count * 3;
          positions[at] = px;
          positions[at + 1] = py;
          positions[at + 2] = pz;
          for (let axis = 0; axis < 3; axis += 1) {
            const value = positions[at + axis];
            if (value < min[axis]) min[axis] = value;
            if (value > max[axis]) max[axis] = value;
          }
          if (colors && rgb) {
            colors[at] = clamp01(rgb[0]);
            colors[at + 1] = clamp01(rgb[1]);
            colors[at + 2] = clamp01(rgb[2]);
          }
          if (intensities && intensity !== undefined) {
            intensities[count] = Math.min(65535, Math.max(0, Math.round(intensity * 65535)));
          }
          if (classifications && classification !== undefined) {
            classifications[count] = Math.min(255, Math.max(0, classification));
          }
          count += 1;
        }
      }

      if (count === 0) return null;
      const finite = min.every(Number.isFinite) && max.every(Number.isFinite);
      return {
        positions: positions.slice(0, count * 3),
        colors: colors?.slice(0, count * 3),
        intensities: intensities?.slice(0, count),
        classifications: classifications?.slice(0, count),
        normalState: "absent",
        pointCount: count,
        bbox: finite
          ? { min: min as [number, number, number], max: max as [number, number, number] }
          : { min: [0, 0, 0], max: [0, 0, 0] },
      };
    },

    close() {
      info = null;
      scans = [];
      window = new Uint8Array(0);
      windowStart = 0;
      scanIndex = 0;
      record = 0;
      recordBase = 0;
    },
  };
}
