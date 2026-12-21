import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * The camera stays where the user put it: a model added to a view that already
 * shows one is not framed, and showing the model origins does not reframe.
 * Only an empty view frames what comes into it. Fitting always looks from the
 * same side (`fitToBounds`), so the view cube's rotation tells a fit from a
 * kept view; the canvas's own pixels tell a kept zoom.
 */

const FACETS = path.resolve(__dirname, "../fixtures/ifc/facets-ifc4.ifc");
const CLASH = path.resolve(__dirname, "../fixtures/ifc/clash-ifc4.ifc");
const rendered = (page: Page) => page.locator("[data-rendered-models]");
const canvas = (page: Page) => page.locator("[data-model-canvas]");

async function rotation(page: Page): Promise<[number, number]> {
  const transform = await page
    .locator("[data-view-cube] [style*='transform-style']")
    .evaluate((element) => (element as HTMLElement).style.transform);
  const match = /rotateX\((-?[\d.e-]+)deg\) rotateY\((-?[\d.e-]+)deg\)/.exec(transform);
  expect(match, transform).not.toBeNull();
  return [Math.round(Number(match![1])), Math.round(Number(match![2]))];
}

/** The share of the canvas drawn on, from its own buffer. */
async function coverage(page: Page): Promise<number> {
  return canvas(page).evaluate((element) => {
    const source = element as HTMLCanvasElement;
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

/** Look from the front, then wheel in over the middle: a view no fit gives. */
async function placeTheCamera(page: Page) {
  await page.locator('[data-cube-face="front"] [data-view-zone="0,0,1"]').click();
  await expect.poll(() => rotation(page)).toEqual([0, 0]);
  const box = (await canvas(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -200);
  await page.waitForTimeout(500);
}

test("a model added to a view keeps the camera where it was", async ({ page }) => {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FACETS]);
  await expect(rendered(page)).toHaveAttribute("data-rendered-models", "1", { timeout: 30_000 });
  // The first model into an empty view is framed.
  const fitted = await rotation(page);
  expect(fitted).not.toEqual([0, 0]);

  await placeTheCamera(page);
  await page.setInputFiles('input[type="file"]', [CLASH]);
  await expect(rendered(page)).toHaveAttribute("data-rendered-models", "2", { timeout: 30_000 });
  await page.waitForTimeout(500);
  expect(await rotation(page)).toEqual([0, 0]);

  // Fit view still frames everything when asked.
  await page.getByRole("button", { name: "Fit view" }).click();
  await expect.poll(() => rotation(page)).toEqual(fitted);
});

test("models opened together into an empty view are framed together", async ({ page }) => {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FACETS]);
  await expect(rendered(page)).toHaveAttribute("data-rendered-models", "1", { timeout: 30_000 });
  const fitted = await rotation(page);

  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FACETS, CLASH]);
  await expect(rendered(page)).toHaveAttribute("data-rendered-models", "2", { timeout: 30_000 });
  await expect.poll(() => rotation(page)).toEqual(fitted);
});

test("showing the model origins keeps the camera where it was", async ({ page }) => {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FACETS]);
  await expect(rendered(page)).toHaveAttribute("data-rendered-models", "1", { timeout: 30_000 });
  await placeTheCamera(page);
  const before = await coverage(page);

  await page.getByRole("button", { name: "Show model origins" }).click();
  await expect(page.getByRole("button", { name: "Hide model origins" })).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(500);
  expect(await rotation(page)).toEqual([0, 0]);
  // The markers add a few pixels; a reframe would change many.
  expect(Math.abs((await coverage(page)) - before)).toBeLessThan(0.03);

  await page.getByRole("button", { name: "Hide model origins" }).click();
  await page.waitForTimeout(300);
  expect(await rotation(page)).toEqual([0, 0]);
});
