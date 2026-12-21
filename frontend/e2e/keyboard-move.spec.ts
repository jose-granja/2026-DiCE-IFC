import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Moving through the model with W A S D (and Q E down and up), as
 * `lib/viewer/fly-keys.ts` describes. The camera has no attribute of its own,
 * so these tests read it by what the canvas draws.
 */

const FACETS = path.resolve(__dirname, "../fixtures/ifc/facets-ifc4.ifc");
const canvas = (page: Page) => page.locator("[data-model-canvas]");
/**
 * What the 3D view drew, from its own buffer (the renderer keeps it): a
 * screenshot of the area would also catch a toast passing over its edge.
 */
const picture = (page: Page) =>
  canvas(page).evaluate((element) => (element as HTMLCanvasElement).toDataURL("image/png"));

/** Wait until two pictures in a row are the same: the fit and its damping are over. */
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

async function hold(page: Page, key: string, ms: number) {
  await page.keyboard.down(key);
  await page.waitForTimeout(ms);
  await page.keyboard.up(key);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FACETS]);
  await expect(page.locator("[data-rendered-models]")).toHaveAttribute("data-rendered-models", "1", {
    timeout: 30_000,
  });
  // Focus on the page, not a control: a click on the canvas's empty corner.
  const box = (await canvas(page).boundingBox())!;
  await page.mouse.click(box.x + 4, box.y + 4);
});

test("W moves the camera, and it stops when the key is released", async ({ page }) => {
  const before = await settled(page);
  await hold(page, "w", 400);
  const after = await settled(page);
  expect(after).not.toBe(before);

  // S brings it back roughly; what matters is that it moved again.
  await hold(page, "s", 400);
  expect(await settled(page)).not.toBe(after);
});

test("each of A D Q E moves the camera", async ({ page }) => {
  test.setTimeout(90_000);
  for (const key of ["a", "d", "q", "e"]) {
    const before = await settled(page);
    await hold(page, key, 300);
    expect(await settled(page), key).not.toBe(before);
  }
});

test("typing in a field does not move the camera", async ({ page }) => {
  await page.evaluate(() => {
    const field = document.createElement("input");
    field.setAttribute("data-test-field", "");
    document.body.append(field);
  });
  const field = page.locator("[data-test-field]");
  await field.focus();
  const before = await settled(page);
  await page.keyboard.type("wasdqe wasdqe", { delay: 40 });
  await expect(field).toHaveValue("wasdqe wasdqe");
  expect(await settled(page)).toBe(before);
});

test("Ctrl+S is not a move", async ({ page }) => {
  const before = await settled(page);
  await page.keyboard.down("Control");
  await hold(page, "s", 300);
  await page.keyboard.up("Control");
  expect(await settled(page)).toBe(before);
});

test("the Fit view tooltip says how to move", async ({ page }) => {
  await page.getByRole("button", { name: "Fit view" }).hover();
  await expect(page.locator("[data-keyboard-move-hint]").first()).toContainText("W A S D");
});
