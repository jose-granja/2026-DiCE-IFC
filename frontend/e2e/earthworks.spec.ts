import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Earthworks cuts and openings: listed under the element they void, not drawn
 * at load, and cuts see-through when they are.
 *
 * `earthworks-ifc4x3.ifc` has a terrain with two cuts, a fill, and a wall with
 * an opening: six things with geometry, three of them voids.
 */

const FIXTURE = path.resolve(__dirname, "../fixtures/ifc/earthworks-ifc4x3.ifc");

const drawn = (page: Page) => page.locator("[data-visible-entities]").first();

async function expectDrawn(page: Page, visible: number, seeThrough: number) {
  await expect(drawn(page)).toHaveAttribute("data-visible-entities", `${visible}/6`);
  await expect(drawn(page)).toHaveAttribute("data-translucent-entities", String(seeThrough));
}

test.beforeEach(async ({ page }) => {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FIXTURE]);
  await expect(page.locator('[data-geometry-ready="true"]')).toBeAttached({ timeout: 60_000 });
  await page.getByRole("tab", { name: "Structure" }).click();
});

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });
const expand = (page: Page, name: string) =>
  row(page, name).getByRole("button", { name: "Expand" }).first().click();

test("lists cuts under their terrain, and draws them only once switched on", async ({ page }) => {
  await expectDrawn(page, 3, 0);
  await expand(page, "Terrain");
  await expect(row(page, "Terrain").getByRole("treeitem")).toHaveCount(2);
  await expect(row(page, "Cut A").getByText("IfcEarthworksCut")).toBeVisible();

  await page.getByRole("button", { name: "Open IFC visibility settings" }).click();
  await page.getByRole("switch", { name: "Show excavations" }).click();
  await expectDrawn(page, 5, 2);
});

test("a cut's eye turns the switch on, then hides that cut alone", async ({ page }) => {
  await expand(page, "Terrain");
  await row(page, "Cut A").getByRole("button", { name: /^Show Cut A \(turns on “Excavations”/ }).click();
  await expectDrawn(page, 5, 2);

  await row(page, "Cut A").getByRole("button", { name: "Hide Cut A" }).click();
  await expectDrawn(page, 4, 1);
  // One hidden cut does not make its terrain read as hidden.
  await row(page, "Terrain").getByRole("button", { name: "Hide Terrain" }).click();
  await expectDrawn(page, 2, 0);
  await row(page, "Terrain").getByRole("button", { name: "Show Terrain" }).click();
  await expectDrawn(page, 5, 2);
});

test("isolating a cut draws it see-through with the switch still off", async ({ page }) => {
  await expand(page, "Terrain");
  await row(page, "Cut B").getByRole("button", { name: "Isolate Cut B" }).click();
  await expectDrawn(page, 1, 1);
});

test("isolating a wall leaves its opening out", async ({ page }) => {
  await page.getByRole("treeitem", { name: /Level 0/ }).last()
    .getByRole("button", { name: "Expand" }).first().click();
  await expand(page, "Wall");
  await expect(row(page, "Opening")).toBeVisible();
  await row(page, "Wall").getByRole("button", { name: "Isolate Wall" }).click();
  await expectDrawn(page, 1, 0);
});
