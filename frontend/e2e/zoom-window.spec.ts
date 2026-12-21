import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Zoom window, beside Fit view: drag a rectangle and the camera zooms to it
 * (`lib/viewer/zoom-window.ts`). The camera has no attribute of its own, so
 * these tests read it by what is drawn and by what the right-click menu finds
 * under the pointer.
 */

const FACETS = path.resolve(__dirname, "../fixtures/ifc/facets-ifc4.ifc");
const canvas = (page: Page) => page.locator("[data-model-canvas]");
const menu = (page: Page) => page.locator("[data-viewer-context-menu]");
const toggle = (page: Page) => page.getByRole("button", { name: "Zoom window" });
const overlay = (page: Page) => page.locator("[data-zoom-window]");
/**
 * What the 3D view drew, from its own buffer (the renderer keeps it): a
 * screenshot of the area would also catch a toast passing over its edge.
 */
const picture = (page: Page) =>
  canvas(page).evaluate((element) => (element as HTMLCanvasElement).toDataURL("image/png"));

async function settled(page: Page): Promise<string> {
  // Three alike in a row: under load a frame can lag behind a moving camera.
  let last = await picture(page);
  let alike = 0;
  await expect
    .poll(async () => {
      const now = await picture(page);
      alike = now === last ? alike + 1 : 0;
      last = now;
      return alike >= 2;
    }, { timeout: 20_000, intervals: [250] })
    .toBe(true);
  return last;
}

/** The class the right-click menu names at a point, or null over nothing. */
async function classAt(page: Page, x: number, y: number): Promise<string | null> {
  await page.mouse.click(x, y, { button: "right" });
  await expect(menu(page)).toBeVisible();
  const match = /Select all (Ifc\w+)/.exec(await menu(page).innerText());
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  return match?.[1] ?? null;
}

/** The share of the canvas drawn on, by pixels unlike the backdrop. */
async function coverage(page: Page): Promise<number> {
  return page.evaluate(() => {
    const source = document.querySelector<HTMLCanvasElement>("[data-model-canvas]")!;
    const copy = document.createElement("canvas");
    copy.width = source.width;
    copy.height = source.height;
    const context = copy.getContext("2d")!;
    context.drawImage(source, 0, 0);
    const { data, width, height } = context.getImageData(0, 0, copy.width, copy.height);
    const i0 = (Math.floor(height / 2) * width + 2) * 4;
    let drawn = 0, all = 0;
    for (let y = 0; y < height; y += 3) {
      for (let x = 0; x < width; x += 3) {
        const i = (y * width + x) * 4;
        all++;
        if (Math.abs(data[i] - data[i0]) + Math.abs(data[i + 1] - data[i0 + 1]) + Math.abs(data[i + 2] - data[i0 + 2]) > 40) drawn++;
      }
    }
    return drawn / all;
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FACETS]);
  await expect(page.locator("[data-rendered-models]")).toHaveAttribute("data-rendered-models", "1", {
    timeout: 30_000,
  });
});

test("the button sits beside Fit view and is off at first", async ({ page }) => {
  await expect(toggle(page)).toBeEnabled();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  const fit = (await page.getByRole("button", { name: "Fit view" }).boundingBox())!;
  const zoom = (await toggle(page).boundingBox())!;
  expect(Math.abs(fit.y - zoom.y)).toBeLessThan(2);
  expect(fit.x - (zoom.x + zoom.width)).toBeLessThan(16);
});

test("a dragged rectangle around an element off-centre brings it to the middle, larger", async ({ page }) => {
  const box = (await canvas(page).boundingBox())!;
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // An element away from the middle of the view: the middle of the drawn
  // pixels left of 40% of the width (the canvas keeps its drawing buffer).
  const spot = await page.evaluate(() => {
    const source = document.querySelector<HTMLCanvasElement>("[data-model-canvas]")!;
    const copy = document.createElement("canvas");
    copy.width = source.width;
    copy.height = source.height;
    const context = copy.getContext("2d")!;
    context.drawImage(source, 0, 0);
    const { data, width, height } = context.getImageData(0, 0, copy.width, copy.height);
    const at = (x: number, y: number) => data.slice((y * width + x) * 4, (y * width + x) * 4 + 3);
    const background = at(2, Math.floor(height / 2));
    let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width * 0.4; x += 2) {
        const pixel = at(x, y);
        if (Math.abs(pixel[0] - background[0]) + Math.abs(pixel[1] - background[1]) + Math.abs(pixel[2] - background[2]) > 40) {
          sx += x; sy += y; n++;
        }
      }
    }
    return n > 50 ? { fx: sx / n / width, fy: sy / n / height } : null;
  });
  expect(spot, "something drawn left of the middle").not.toBeNull();
  const point = { x: box.x + box.width * spot!.fx, y: box.y + box.height * spot!.fy };
  const type = await classAt(page, point.x, point.y);
  const found = type ? { ...point, type } : null;
  expect(found, "an element off the middle of the view").not.toBeNull();
  const before = await settled(page);
  const coveredBefore = await coverage(page);

  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(overlay(page)).toBeVisible();

  const half = 30;
  await page.mouse.move(found!.x - half, found!.y - half);
  await page.mouse.down();
  await page.mouse.move(found!.x, found!.y, { steps: 4 });
  await expect(page.locator("[data-zoom-window-rect]")).toBeVisible();
  await page.mouse.move(found!.x + half, found!.y + half, { steps: 4 });
  await page.mouse.up();

  // One zoom, then the layer is gone and the view orbits again.
  await expect(overlay(page)).toHaveCount(0);
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  expect(await settled(page)).not.toBe(before);
  // The element filled a 60 px square; now it fills most of the view.
  const coveredAfter = await coverage(page);
  expect(coveredAfter).toBeGreaterThan(Math.max(coveredBefore * 3, 0.3));
  expect(await classAt(page, middle.x, middle.y)).toBe(found!.type);
  await canvas(page).screenshot({ path: test.info().outputPath("after-zoom.png") });
});

test("Esc, or a click without a drag, leaves without moving the camera", async ({ page }) => {
  const before = await settled(page);
  await toggle(page).click();
  await expect(overlay(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(overlay(page)).toHaveCount(0);

  await toggle(page).click();
  const box = (await canvas(page).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(overlay(page)).toHaveCount(0);
  expect(await settled(page)).toBe(before);
});

test("zooming in mid-measurement keeps the first point, and Esc there leaves only the zoom", async ({ page }) => {
  await page.getByRole("tab", { name: "Measure" }).click();
  await page.getByRole("button", { name: "Distance" }).click();
  const box = (await canvas(page).boundingBox())!;
  // The fixture's middle box is in the middle of the fitted view.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.getByText(/Click a second point/)).toBeVisible();

  await toggle(page).click();
  await page.keyboard.press("Escape");
  await expect(overlay(page)).toHaveCount(0);
  await expect(page.getByText(/Click a second point/)).toBeVisible();

  // And a real zoom keeps it too.
  await toggle(page).click();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 4 });
  await page.mouse.up();
  await expect(overlay(page)).toHaveCount(0);
  await expect(page.getByText(/Click a second point/)).toBeVisible();
});
