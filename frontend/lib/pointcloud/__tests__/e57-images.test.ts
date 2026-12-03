import { describe, expect, it } from "vitest";
import { decodePointCloud } from "../decode";
import { readE57Xml } from "../e57";
import { panoramaStations, parseE57Photos, readE57Image, rotate, sphericalDirection } from "../e57-images";
import { e57Fixture } from "./e57-fixture";

/** A "picture" long enough to cross several 1020-byte pages, so the checksums must be skipped. */
const picture = (seed: number, length = 3500) => Uint8Array.from({ length }, (_, i) => (i * 31 + seed) & 0xff);
const yaw = (degrees: number): [number, number, number, number] => {
  const half = (degrees * Math.PI) / 360;
  return [Math.cos(half), 0, 0, Math.sin(half)];
};

async function photosOf(bytes: Uint8Array<ArrayBuffer>) {
  const blob = new Blob([bytes]);
  const { xml, pageSize } = await readE57Xml(blob);
  return { blob, photos: parseE57Photos(xml, pageSize) };
}

describe("E57 photographs", () => {
  it.each([false, true])("reads a panorama's pose and exact bytes (XML first: %s)", async (xmlFirst) => {
    const bytes = picture(7);
    const { blob, photos } = await photosOf(e57Fixture(
      [{ points: [[0, 0, 0], [1, 1, 1]], translation: [500, 600, 20] }],
      { xmlFirst, images: [{ name: "Station 1", scan: 0, kind: "spherical", bytes, translation: [500, 600, 21.5], rotation: yaw(90) }] },
    ));

    expect(photos).toHaveLength(1);
    expect(photos[0]).toMatchObject({ name: "Station 1", kind: "spherical", position: [500, 600, 21.5], width: 8, height: 4 });
    expect(photos[0].rotation[0]).toBeCloseTo(Math.SQRT1_2);
    expect(new Uint8Array(await (await readE57Image(blob, photos[0].image)).arrayBuffer())).toEqual(bytes);
  });

  it("places poses written in their scan's frame at that scan", async () => {
    const images = [0, 1].flatMap((scan) => [0, 90, 180].map((turn) => ({
      name: `Image (Az:${turn})`, scan, kind: "pinhole" as const, bytes: picture(turn + scan, 200),
      translation: [0.05, 0, 0.1] as [number, number, number], rotation: yaw(turn),
    })));
    const { photos } = await photosOf(e57Fixture([
      { points: [[0, 0, 0]], translation: [0, 0, 0] },
      { points: [[0, 0, 0]], translation: [12, -2, 0], rotation: yaw(90) },
    ], { images }));

    // Second scan: its own 90° turn takes the camera's 5 cm offset from +x to +y.
    const second = photos.slice(3);
    for (const photo of second) {
      expect(photo.position[0]).toBeCloseTo(12);
      expect(photo.position[1]).toBeCloseTo(-1.95);
      expect(photo.position[2]).toBeCloseTo(0.1);
    }
    // And the scan's turn is added to the camera's.
    const forward = rotate(second[1].rotation, [1, 0, 0]);
    expect(forward[0]).toBeCloseTo(-1);
    expect(forward[1]).toBeCloseTo(0);
  });

  it("keeps file-frame poses as they are", async () => {
    const { photos } = await photosOf(e57Fixture(
      [{ points: [[0, 0, 0]], translation: [40, 30, 0] }],
      { images: [{ name: "p", scan: 0, kind: "spherical", bytes: picture(1), translation: [40, 30, 0.2] }] },
    ));
    expect(photos[0].position).toEqual([40, 30, 0.2]);
  });

  it("gathers one scanner position's photographs into one place, and each panorama is its own", async () => {
    const { photos } = await photosOf(e57Fixture(
      [{ points: [[0, 0, 0]], translation: [10, 20, 0] }, { points: [[0, 0, 0]], translation: [30, 20, 0] }],
      { images: [
        { name: "a", scan: 0, kind: "pinhole", bytes: picture(1, 100), translation: [10, 20, 1] },
        { name: "b", scan: 0, kind: "pinhole", bytes: picture(2, 100), translation: [10, 20, 1] },
        { name: "Pano", scan: 1, kind: "spherical", bytes: picture(3, 100), translation: [30, 20, 1.5] },
      ] },
    ));
    const stations = panoramaStations(photos, [10, 20, 0]);
    expect(stations).toHaveLength(2);
    expect(stations[0]).toMatchObject({ name: "", position: [0, 1, -0] });
    expect(stations[0].photos.map((photo) => [photo.name, photo.kind])).toEqual([["a", "flat"], ["b", "flat"]]);
    expect(stations[1]).toMatchObject({ name: "Pano", position: [20, 1.5, -0] });
    expect(stations[1].photos[0].kind).toBe("spherical");
  });

  it("returns stations with the decoded cloud, in its frame", async () => {
    const cloud = await decodePointCloud(new Blob([e57Fixture(
      [{ points: [[0, 0, 0], [2, 0, 0]], translation: [600_000, 4_650_000, 100] }],
      { images: [{ name: "Pano", scan: 0, kind: "spherical", bytes: picture(9), translation: [600_000.5, 4_650_002, 101.6] }] },
    )]), "e57");
    expect(cloud.stations).toHaveLength(1);
    const [x, y, z] = cloud.stations[0].position;
    // Undo the decoder's (x, z, −y) and its origin: back to the file's coordinates.
    expect(cloud.origin[0] + x).toBeCloseTo(600_000.5, 6);
    expect(cloud.origin[1] - z).toBeCloseTo(4_650_002, 6);
    expect(cloud.origin[2] + y).toBeCloseTo(101.6, 6);
  });

  it("finds no stations in a file without photographs, or in another format", async () => {
    const cloud = await decodePointCloud(new Blob([e57Fixture([{ points: [[1, 2, 3]] }])]), "e57");
    expect(cloud.stations).toEqual([]);
  });

  it("refuses a picture that runs past the end of the file", async () => {
    const bytes = e57Fixture([{ points: [[0, 0, 0]] }], { images: [{ name: "p", kind: "spherical", bytes: picture(1) }] });
    const { photos } = await photosOf(bytes);
    await expect(readE57Image(new Blob([bytes.subarray(0, 1500)]), photos[0].image)).rejects.toThrow(/past the end/);
  });

  it("points a panorama's middle column along +y, and its middle row at the horizon", () => {
    const photo = { width: 8, height: 4, pixelWidth: Math.PI / 4, pixelHeight: Math.PI / 4 };
    const middle = sphericalDirection(photo, 4, 2);
    expect(middle[0]).toBeCloseTo(0);
    expect(middle[1]).toBeCloseTo(1);
    expect(middle[2]).toBeCloseTo(0);
    expect(sphericalDirection(photo, 4, 0)[2]).toBeCloseTo(1);
  });

  it("anchors a partial panorama at its middle column, not its first", () => {
    // A 120° band: its middle still looks along +y, and its edges 60° either side.
    const photo = { width: 4, height: 2, pixelWidth: Math.PI / 6, pixelHeight: Math.PI / 6 };
    const middle = sphericalDirection(photo, 2, 1);
    expect(middle[0]).toBeCloseTo(0);
    expect(middle[1]).toBeCloseTo(1);
    const left = sphericalDirection(photo, 0, 1);
    expect(Math.atan2(left[1], left[0])).toBeCloseTo(Math.PI / 2 + Math.PI / 3);
    const right = sphericalDirection(photo, 4, 1);
    expect(Math.atan2(right[1], right[0])).toBeCloseTo(Math.PI / 2 - Math.PI / 3);
  });
});
