import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { e57Fixture, type FixtureImage } from "../lib/pointcloud/__tests__/e57-fixture";

/**
 * Point clouds in the viewer.
 *
 * The fixtures are a 5 m floor patch with a 3 m wall, 1 968 points, in each
 * format; the LAS carries survey coordinates (the wall fixture's own map
 * position) and the others are local. What is asserted is what the renderer
 * actually holds — the `data-point-clouds` marker — not that a list row exists.
 */

const FIXTURES = path.resolve(__dirname, "../fixtures");
const WALL = path.join(FIXTURES, "ifc/georeferenced-wall-ifc4.ifc");
const cloud = (name: string) => path.join(FIXTURES, "pointcloud", name);

const marker = (page: Page) => page.locator("[data-point-clouds]");

async function load(page: Page, files: string[]) {
  await page.setInputFiles('input[type="file"]', files);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/viewer");
  await expect(page.getByRole("heading", { name: "Viewer", level: 1 })).toBeVisible();
  // The point-cloud list sits under the model list.
  await page.getByRole("tab", { name: /models|modelos/i }).click();
});

for (const format of ["las", "ply", "pcd", "pts", "xyz"]) {
  test(`draws a .${format} point cloud`, async ({ page }) => {
    await load(page, [cloud(`patch.${format}`)]);

    await expect(marker(page)).toHaveAttribute("data-point-count", "1968", { timeout: 20_000 });
    await expect(page.locator(`[data-point-cloud-item="patch.${format}"]`)).toBeVisible();
  });
}

test("places a survey-coordinate cloud on the model it was surveyed beside", async ({ page }) => {
  await load(page, [WALL]);
  await expect(page.locator("[data-rendered-models]")).toHaveAttribute("data-rendered-models", "1", {
    timeout: 30_000,
  });

  await load(page, [cloud("patch.las")]);
  await expect(marker(page)).toHaveAttribute("data-point-count", "1968", { timeout: 20_000 });

  // The cloud's own coordinates are around (-40 000, 180 000). Put in the wrong
  // frame it would be a hundred kilometres from the model; placed against the
  // model's map position it is within a few metres of the scene origin.
  const bounds = (await marker(page).getAttribute("data-point-bounds"))!.split(",").map(Number);
  expect(bounds).toHaveLength(6);
  for (const value of bounds) expect(Math.abs(value)).toBeLessThan(10);
  // Floor to the top of the wall: about 3 m of height.
  expect(bounds[4] - bounds[1]).toBeGreaterThan(2.5);
});

test("says so when a cloud has nothing to be placed against, and still draws it", async ({ page }) => {
  await load(page, [cloud("patch.las")]);
  await expect(marker(page)).toHaveAttribute("data-point-count", "1968", { timeout: 20_000 });

  // A survey cloud keeps its map frame even before a model supplies the map
  // origin; the list explains instead of silently hiding it.
  await expect(page.locator("[data-point-cloud-item] [role=status]")).toBeVisible();
});

for (const cloudFirst of [false, true]) {
  test(`aligns translation-only E57 scans with the IFC (cloud first: ${cloudFirst})`, async ({ page }) => {
    const loadModel = async () => {
      await load(page, [WALL]);
      await expect(page.locator("[data-rendered-models]")).toHaveAttribute("data-rendered-models", "1", { timeout: 30_000 });
    };
    if (!cloudFirst) await loadModel();
    const points: [number, number, number][] = [[0, 0, 0], [1, 0, 0], [0, 2, 3], [1, 2, 3]];
    await page.setInputFiles('input[type="file"]', {
      name: "survey.e57", mimeType: "application/octet-stream",
      buffer: Buffer.from(e57Fixture([
        { points, translation: [-40_000, 180_000, 190] },
        { points, translation: [-39_998, 180_000, 190] },
      ])),
    });
    await expect(marker(page)).toHaveAttribute("data-point-count", "8", { timeout: 20_000 });
    const row = page.locator('[data-point-cloud-item="survey.e57"]');
    await expect(row.getByRole("combobox", { name: "Coordinates" })).toContainText("Map");
    if (cloudFirst) await loadModel();
    await expect(row.locator("[role=status]")).toHaveCount(0);

    // Both scans share the model's map frame, with their own 2 m separation.
    // Losing the translations overlaps them; applying model placement twice
    // puts them hundreds of kilometres away. Assert the rendered coordinates.
    await expect.poll(async () => {
      const bounds = (await marker(page).getAttribute("data-point-bounds"))!.split(",").map(Number);
      return Math.max(...bounds.map(Math.abs));
    }).toBeLessThan(10);
    const bounds = (await marker(page).getAttribute("data-point-bounds"))!.split(",").map(Number);
    expect(bounds[3] - bounds[0]).toBeCloseTo(3, 3);
    expect(bounds[4] - bounds[1]).toBeCloseTo(3, 3);
    expect(bounds[5] - bounds[2]).toBeCloseTo(2, 3);
  });
}

test("colour, visibility and removal reach the scene", async ({ page }) => {
  await load(page, [cloud("patch.pts")]);
  await expect(marker(page)).toHaveAttribute("data-points-visible", "1968", { timeout: 20_000 });

  const row = page.locator('[data-point-cloud-item="patch.pts"]');
  await row.getByRole("combobox", { name: /colour|cor/i }).click();
  await page.getByRole("option", { name: /height|altura/i }).click();

  await row.getByRole("button", { name: /^(hide|ocultar) patch\.pts/i }).click();
  await expect(marker(page)).toHaveAttribute("data-points-visible", "0");

  await row.getByRole("button", { name: /^(remove|remover) patch\.pts/i }).click();
  await expect(marker(page)).toHaveCount(0);
  await expect(page.locator("[data-point-cloud-item]")).toHaveCount(0);
});

test("a file that is not a point cloud fails with a message instead of hanging", async ({ page }) => {
  await page.setInputFiles('input[type="file"]', [
    { name: "broken.las", mimeType: "application/octet-stream", buffer: Buffer.from("not a las file") },
  ]);
  await expect(page.locator('[data-point-cloud-item="broken.las"]')).toContainText(/LAS|magic|header/i, {
    timeout: 20_000,
  });
  await expect(marker(page)).toHaveCount(0);
});

/*
  LAZ needs a compressed file, and there is no compressor here to make one. Run
  against a real file with POINT_CLOUD_TEST_LAZ=/path/to/file.laz; skipped
  without one, as `lib/signing/__tests__/real-container.test.ts` is.
*/
const lazFixture = process.env.POINT_CLOUD_TEST_LAZ;
test("decodes a real .laz in the browser", async ({ page }) => {
  test.skip(!lazFixture || !existsSync(lazFixture), "set POINT_CLOUD_TEST_LAZ to a .laz file");
  test.setTimeout(120_000);

  await load(page, [lazFixture as string]);
  const name = path.basename(lazFixture as string);
  await expect(page.locator(`[data-point-cloud-item="${name}"]`)).toBeVisible();
  await expect(marker(page)).toHaveAttribute("data-point-count", /^[1-9]\d{4,}$/, { timeout: 100_000 });
});

/** Pixels in the model canvas darker than `limit` (0–255 luma), over opaque ones. */
async function darkPixels(page: Page, limit = 60): Promise<number> {
  return page.evaluate(async (threshold) => {
    const canvas = document.querySelector<HTMLCanvasElement>("[data-model-canvas]")!;
    // Two frames, so the switch has reached the renderer before the read.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const image = new Image();
    image.src = canvas.toDataURL("image/png");
    await image.decode();
    const copy = document.createElement("canvas");
    copy.width = image.width;
    copy.height = image.height;
    const context = copy.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, copy.width, copy.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      if (data[i + 3] > 200 && luma < threshold) count += 1;
    }
    return count;
  }, limit);
}

test("shades a cloud's edges by default, like ifclite.com, and can be switched off", async ({ page }) => {
  await load(page, [cloud("patch.ply")]);
  await expect(marker(page)).toHaveAttribute("data-point-count", "1968", { timeout: 20_000 });
  await page.getByRole("button", { name: "Zoom to patch.ply" }).click();

  // On by default, and points start at 4 px.
  const toggle = page.getByRole("switch", { name: "Edge shading" });
  await expect(toggle).toBeChecked();
  await expect(marker(page)).toHaveAttribute("data-point-edge-shading", "true");
  await expect(page.getByRole("slider", { name: "Point size" })).toHaveAttribute("aria-valuenow", "4");

  // The shading is the dark outline round the silhouette and along each step
  // in depth (where the wall stands on the floor); a flat-coloured cloud on a
  // light backdrop has almost none of those pixels.
  await page.waitForTimeout(500);
  const shaded = await darkPixels(page);
  await toggle.click();
  await expect(marker(page)).toHaveAttribute("data-point-edge-shading", "false");
  const flat = await darkPixels(page);
  expect(shaded).toBeGreaterThan(200);
  expect(shaded).toBeGreaterThan(flat * 3);

  // And back: the same picture as before, not a slowly drifting one.
  await toggle.click();
  expect(Math.abs((await darkPixels(page)) - shaded)).toBeLessThan(shaded * 0.05);
});

/** The model canvas's pixels, read after two frames. */
async function framePixels(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>("[data-model-canvas]")!;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const image = new Image();
    image.src = canvas.toDataURL("image/png");
    await image.decode();
    const copy = document.createElement("canvas");
    copy.width = image.width;
    copy.height = image.height;
    const context = copy.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return Array.from(context.getImageData(0, 0, copy.width, copy.height).data);
  });
}

test("edge-shaded clouds are still hidden by the model in front of them", async ({ page }) => {
  // The shading draws the cloud through a full-screen pass that writes the
  // cloud's own depth. Without that depth the cloud paints over the wall it was
  // scanned beside, which changes a great many pixels; with it, switching the
  // shading on changes only the edges.
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  // The model first, so the survey cloud is placed against its map position —
  // beside and in front of the wall rather than a hundred kilometres away.
  await load(page, [WALL]);
  await expect(page.locator("[data-rendered-models]")).toHaveAttribute("data-rendered-models", "1", {
    timeout: 30_000,
  });
  await load(page, [cloud("patch.las")]);
  await expect(marker(page)).toHaveAttribute("data-point-count", "1968", { timeout: 20_000 });
  await page.getByRole("button", { name: "Zoom to patch.las" }).click();
  await page.waitForTimeout(800);

  const shaded = await framePixels(page);
  await page.getByRole("switch", { name: "Edge shading" }).click();
  await expect(marker(page)).toHaveAttribute("data-point-edge-shading", "false");
  const flat = await framePixels(page);

  let changed = 0;
  let wall = 0;
  for (let i = 0; i < flat.length; i += 4) {
    const luma = (data: number[]) => 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    if (Math.abs(luma(shaded) - luma(flat)) > 40) changed += 1;
    // The wall's grey, as drawn without the shading.
    if (Math.abs(flat[i] - flat[i + 1]) < 8 && Math.abs(flat[i + 1] - flat[i + 2]) < 8 && luma(flat) < 200) wall += 1;
  }
  console.log(`EDL-DIFF changed=${changed} wall=${wall} total=${flat.length / 4}`);
  expect(changed).toBeGreaterThan(0);
  expect(changed).toBeLessThan(wall * 0.25);
  expect(errors.filter((error) => /shader|WebGL|GL_/i.test(error))).toEqual([]);
});

// ---------------------------------------------------------------------------
// Photographs inside an E57.

/** 16 × 8 JPEG: the left half red, the right half blue. */
const HALF_RED_HALF_BLUE = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAIABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDxSuPoor73wk/5jv8AuH/7kP0/xc/5gf8AuJ/7jP/Z",
  "base64",
);

const SCAN: [number, number, number][] = [[-3, -3, 0], [3, -3, 0], [3, 3, 0], [-3, 3, 0], [0, 0, 2]];

async function loadE57(page: Page, images: FixtureImage[]) {
  await page.setInputFiles('input[type="file"]', {
    name: "photos.e57",
    mimeType: "application/octet-stream",
    buffer: Buffer.from(e57Fixture([{ points: SCAN }], { images })),
  });
  await expect(marker(page)).toHaveAttribute("data-point-count", String(SCAN.length), { timeout: 20_000 });
}

/**
 * How much of a canvas is red, and how much blue (0–1 each): the photo view's
 * own canvas by default, or the model's, where the photo is laid over the model.
 */
async function panoramaColours(page: Page, selector = "[data-panorama-canvas]") {
  return page.evaluate(async (selector) => {
    const canvas = document.querySelector<HTMLCanvasElement>(selector)!;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const image = new Image();
    image.src = canvas.toDataURL("image/png");
    await image.decode();
    const copy = document.createElement("canvas");
    copy.width = image.width;
    copy.height = image.height;
    const context = copy.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, copy.width, copy.height).data;
    let red = 0;
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 150 && data[i + 2] < 100) red += 1;
      if (data[i + 2] > 150 && data[i] < 100) blue += 1;
    }
    return { red: red / (data.length / 4), blue: blue / (data.length / 4) };
  }, selector);
}

test("marks where an E57's 360° photo was taken, opens it, and goes back to the model", async ({ page }) => {
  await loadE57(page, [{ name: "Station 7", scan: 0, kind: "spherical", bytes: HALF_RED_HALF_BLUE, width: 16, height: 8, translation: [0, 0, 1.5] }]);

  await expect(page.locator("[data-point-cloud-photos]")).toBeVisible();
  const pin = page.locator('[data-panorama-marker="Station 7"]');
  await expect(pin).toBeVisible();
  await pin.click();

  const viewer = page.locator('[data-panorama-viewer="spherical"]');
  await expect(viewer).toBeVisible();
  await expect(page.locator("[data-panorama-title]")).toHaveText("Station 7");
  await expect(page.locator('[data-panorama-canvas="ready"]')).toBeVisible({ timeout: 10_000 });
  // The pins are for the model view; they are not drawn over the photo.
  await expect(pin).toHaveCount(0);

  // The picture is on the sphere: one half of it ahead, the other half behind.
  const ahead = await panoramaColours(page);
  expect(ahead.red + ahead.blue).toBeGreaterThan(0.5);
  await page.locator("[data-panorama-canvas]").focus();
  // 36 × 5°: turn round.
  for (let i = 0; i < 36; i += 1) await page.keyboard.press("ArrowLeft");
  const behind = await panoramaColours(page);
  expect(Math.sign(behind.red - behind.blue)).toBe(-Math.sign(ahead.red - ahead.blue));

  await page.getByRole("button", { name: /back to model|voltar ao modelo/i }).click();
  await expect(viewer).toHaveCount(0);
  await expect(pin).toBeVisible();

  // Esc goes back too, and the list opens the same place.
  await page.locator('[data-panorama-open="Station 7"]').click();
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
});

test("lays a 360° photo over the model from where it was taken, fades it, and puts the camera back", async ({ page }) => {
  await loadE57(page, [{ name: "Station 7", scan: 0, kind: "spherical", bytes: HALF_RED_HALF_BLUE, width: 16, height: 8, translation: [0, 0, 1.5] }]);
  const model = "[data-model-canvas]";
  const before = await panoramaColours(page, model);
  expect(before.red + before.blue).toBeLessThan(0.05);

  await page.locator('[data-panorama-marker="Station 7"]').click();
  await page.getByRole("button", { name: /over the model|sobre o modelo/i }).click();
  const viewer = page.locator('[data-panorama-viewer="spherical"]');
  await expect(viewer).toHaveAttribute("data-panorama-mode", "overlay");
  // The photo view's own canvas is gone: the photo is drawn by the model view.
  await expect(page.locator("[data-panorama-canvas]")).toHaveCount(0);
  const layer = page.locator('[data-panorama-overlay="ready"]');
  await expect(layer).toBeVisible({ timeout: 10_000 });

  // All photo: the model's canvas shows the picture, half of it ahead and half behind.
  const fade = page.getByRole("slider", { name: /photo over the model|fotografia sobre o modelo/i });
  await fade.focus();
  await page.keyboard.press("End");
  const ahead = await panoramaColours(page, model);
  expect(ahead.red + ahead.blue).toBeGreaterThan(0.5);
  await layer.focus();
  for (let i = 0; i < 36; i += 1) await page.keyboard.press("ArrowLeft");
  const behind = await panoramaColours(page, model);
  expect(Math.sign(behind.red - behind.blue)).toBe(-Math.sign(ahead.red - ahead.blue));

  // All model: the picture fades out.
  await fade.focus();
  await page.keyboard.press("Home");
  const faded = await panoramaColours(page, model);
  expect(faded.red + faded.blue).toBeLessThan(0.05);

  // Back to the model, with the camera where it was; the next photo opens the same way.
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(page.locator('[data-panorama-marker="Station 7"]')).toBeVisible();
  await page.locator('[data-panorama-open="Station 7"]').click();
  await expect(viewer).toHaveAttribute("data-panorama-mode", "overlay");
  await page.getByRole("button", { name: /back to model|voltar ao modelo/i }).click();
  await expect(viewer).toHaveCount(0);
});

test("shows a scanner position's separate photos flat, one at a time", async ({ page }) => {
  await loadE57(page, [
    { name: "Image (Az:0)", scan: 0, kind: "pinhole", bytes: HALF_RED_HALF_BLUE, width: 16, height: 8, translation: [0, 0, 0.1] },
    { name: "Image (Az:90)", scan: 0, kind: "pinhole", bytes: HALF_RED_HALF_BLUE, width: 16, height: 8, translation: [0, 0, 0.1] },
  ]);

  // Both photos were taken from one place: one pin.
  await expect(page.locator("[data-panorama-marker]")).toHaveCount(1);
  await page.locator("[data-panorama-marker]").click();

  await expect(page.locator('[data-panorama-viewer="flat"]')).toBeVisible();
  const photo = page.locator("[data-panorama-flat]");
  await expect(photo).toBeVisible({ timeout: 10_000 });
  expect(await photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(16);
  await expect(page.locator("[data-panorama-photo-count]")).toContainText(/1\D+2/);
  await page.getByRole("button", { name: /next photo|fotografia seguinte/i }).click();
  await expect(page.locator("[data-panorama-photo-count]")).toContainText(/2\D+2/);

  await page.getByRole("button", { name: /back to model|voltar ao modelo/i }).click();
  await expect(page.locator("[data-panorama-viewer]")).toHaveCount(0);
});
