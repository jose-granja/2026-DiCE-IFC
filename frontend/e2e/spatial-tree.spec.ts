import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * The Structure tab's tree: elements grouped by IFC class, and spaces
 * grouped the same way one level up.
 *
 * `spaces-ifc4.ifc` exists for this — three `IfcSpace`s and a wall under one
 * storey, with a wall that carries no geometric representation at all (legal
 * IFC), which is what exercises the "class known from properties, not
 * geometry" backfill path.
 */

const FIXTURE = path.resolve(__dirname, "../fixtures/ifc/spaces-ifc4.ifc");

async function openStorey(page: Page) {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FIXTURE]);
  await expect(page.locator('[data-geometry-ready="true"]')).toBeAttached({
    timeout: 60_000,
  });

  await page.getByRole("tab", { name: "Structure" }).click();
  const storey = page.getByRole("treeitem", { name: /Level 0/ }).first();
  await storey.getByRole("button", { name: "Expand" }).first().click();
}

test("groups a storey's IfcSpace children under one collapsible IfcSpace group", async ({
  page,
}) => {
  await openStorey(page);

  // The group's own clickable header — not the `treeitem` div, which also
  // wraps its (currently expanded) children and so is not what a click on
  // the header itself resolves to.
  const spaceGroupHeader = page.getByRole("button", { name: /^IfcSpace/ });
  await expect(spaceGroupHeader).toBeVisible();
  await expect(spaceGroupHeader).toContainText("3");

  // Each space is still its own real, independently expandable tree node —
  // only the listing is grouped, not the node — so it shows by name.
  await expect(page.getByRole("treeitem", { name: /Office 101/ })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /Office 102/ })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /Corridor/ })).toBeVisible();

  // Collapsing the group hides its spaces without touching the wall group.
  await spaceGroupHeader.click();
  await expect(page.getByRole("treeitem", { name: /Office 101/ })).toHaveCount(0);
  await expect(page.getByRole("treeitem", { name: /^IfcWall/ })).toBeVisible();
});

test("groups elements by class and shows a class badge, even for a representation-less entity", async ({
  page,
}) => {
  await openStorey(page);

  const wallGroup = page.getByRole("treeitem", { name: /^IfcWall/ }).first();
  await expect(wallGroup).toContainText("1");

  // "Wall A" has `Representation = $` — no mesh, so its class cannot come
  // from geometry. It still lands in the IfcWall group and carries the
  // IfcWall badge once the properties fetch backfills `entityTypeByRef`.
  const wallRow = page.getByRole("treeitem", { name: /^Wall A/ });
  await expect(wallRow).toBeVisible();
  await expect(wallRow.getByText("IfcWall", { exact: true })).toBeVisible();
});

test("carries a class badge for every spatial-structure node, not only elements", async ({
  page,
}) => {
  await openStorey(page);

  // Every level of the decomposition — project, site, building, storey — not
  // a hardcoded subset. The row's own select button (as opposed to its
  // Collapse/Expand or Hide/Isolate buttons) names itself "<label> <badge>",
  // so this checks the badge lands on the right row for each level.
  await expect(
    page.getByRole("button", { name: "DiCE-IFC Spaces Fixture IfcProject" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Site IfcSite" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Building IfcBuilding" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Level 0.*IfcBuildingStorey/ }),
  ).toBeVisible();
});

test("selecting a spatial node shows its own properties, not a descendant's", async ({
  page,
}) => {
  await openStorey(page);

  // Clicking the storey's own row selects the whole subtree (so Hide/Isolate
  // apply to everything inside), but the information panel must resolve to
  // the storey's *own* attributes — not an arbitrary descendant that
  // traversal happened to visit last.
  await page.getByRole("button", { name: /^Level 0/ }).click();

  await expect(page.getByRole("heading", { name: "Level 0" })).toBeVisible();
  await expect(page.getByText("IfcBuildingStorey", { exact: true }).first()).toBeVisible();

  // Its own GlobalId, unique to the storey — proof this is the storey's own
  // record and not, say, "Wall A"'s (the last element the subtree traversal
  // would otherwise have visited).
  await expect(page.getByText("3ZvctVUKr0kugbFTf53O9L")).toBeVisible();
});

test("opens an element onto its aggregated parts, at any depth, as ifclite.com does", async ({
  page,
}) => {
  // A curtain wall's plates and members are only aggregated into it, never
  // contained in the storey; so are this pier's column and, one level
  // further down, its footing. A tree of containment alone showed the pier
  // and nothing that draws it.
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [
    path.resolve(__dirname, "../fixtures/ifc/alignment-referenced-ifc4x3.ifc"),
  ]);
  await page.getByRole("tab", { name: "Structure" }).click();

  const pier = page.getByRole("treeitem", { name: /^Pier A/ });
  await expect(pier).toBeVisible({ timeout: 60_000 });
  await pier.getByRole("button", { name: "Expand" }).first().click();
  const stem = page.getByRole("treeitem", { name: /^Pier stem/ });
  await expect(stem.getByText("IfcColumn", { exact: true })).toBeVisible();
  await stem.getByRole("button", { name: "Expand" }).first().click();
  const footing = page.getByRole("treeitem", { name: /^Pier footing/ });
  await expect(footing.getByText("IfcFooting", { exact: true })).toBeVisible();

  // Selecting the whole selects its parts too, and the panel still shows the
  // pier — what was clicked — not the last part.
  await pier.getByRole("button", { name: /^Pier A/ }).click();
  await expect(footing).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Pier A", exact: true })).toBeVisible();
});

test("hides and isolates a whole class group from its header", async ({ page }) => {
  await openStorey(page);

  const wallGroup = page.getByRole("treeitem", { name: /^IfcWall/ }).first();
  await wallGroup.getByRole("button", { name: "Hide IfcWall" }).click();
  await expect(wallGroup.getByRole("button", { name: "Show IfcWall" })).toBeVisible();
  // The element row under it reads as hidden too: the group hid its elements.
  const wallRow = page.getByRole("treeitem", { name: /^Wall A/ });
  await expect(wallRow.getByRole("button", { name: "Show Wall A" })).toBeVisible();
  await wallGroup.getByRole("button", { name: "Show IfcWall" }).click();
  await expect(wallRow.getByRole("button", { name: "Hide Wall A" })).toBeVisible();

  await wallGroup.getByRole("button", { name: "Isolate IfcWall" }).click();
  await expect(
    wallGroup.getByRole("button", { name: "Clear isolation for IfcWall" }),
  ).toHaveAttribute("aria-pressed", "true");

  // The IfcSpace group has the same two buttons.
  await expect(
    page.getByRole("button", { name: "Hide IfcSpace" }).first(),
  ).toBeVisible();
});

/**
 * Zoom to, and the row's right-click menu. `facets-ifc4.ifc` has two walls on
 * Level 0 and a slab on Level 1, all drawn, so a zoom to one of them visibly
 * changes the view.
 */
const FACETS = path.resolve(__dirname, "../fixtures/ifc/facets-ifc4.ifc");
const treeMenu = (page: Page) => page.locator("[data-tree-context-menu]");
const canvasImage = (page: Page) =>
  page
    .locator("[data-model-canvas]")
    .evaluate((element) => (element as HTMLCanvasElement).toDataURL("image/png"));
const cubeRotation = (page: Page) =>
  page
    .locator("[data-view-cube] [style*='transform-style']")
    .evaluate((element) => (element as HTMLElement).style.transform);

async function openFacets(page: Page) {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FACETS]);
  await expect(page.locator('[data-geometry-ready="true"]')).toBeAttached({ timeout: 60_000 });
  await page.getByRole("tab", { name: "Structure" }).click();
  for (const storey of ["Level 0", "Level 1"]) {
    await page
      .getByRole("treeitem", { name: new RegExp(storey) })
      .first()
      .getByRole("button", { name: "Expand" })
      .first()
      .click();
  }
  await expect(page.getByRole("treeitem", { name: /^Slab A/ })).toBeVisible();
}

test("double-clicking an element in the tree zooms to it, from the side the view already looks from", async ({
  page,
}) => {
  await openFacets(page);
  const before = await canvasImage(page);
  const rotation = await cubeRotation(page);

  await page.getByRole("button", { name: /^Slab A/ }).dblclick();

  await expect.poll(() => canvasImage(page), { timeout: 10_000 }).not.toBe(before);
  expect(await cubeRotation(page)).toBe(rotation);
  await expect(page.getByRole("treeitem", { name: /^Slab A/ })).toHaveAttribute("aria-selected", "true");
});

test("double-clicking an element with no geometry says there is nothing to zoom to", async ({ page }) => {
  await openStorey(page);
  await page.getByRole("button", { name: /^Wall A/ }).dblclick();
  await expect(page.getByText("Wall A has nothing drawn to zoom to.")).toBeVisible();
});

test("a row's right-click menu zooms to, hides, isolates and makes see-through that row", async ({ page }) => {
  await openFacets(page);
  const wall = page.getByRole("treeitem", { name: /^Wall A/ });
  const row = wall.getByRole("button", { name: /^Wall A/ });

  await row.click({ button: "right" });
  await expect(treeMenu(page).getByRole("menuitem")).toHaveText([
    "Zoom to",
    "Hide",
    "Isolate",
    "Make transparent",
  ]);
  const before = await canvasImage(page);
  await treeMenu(page).getByRole("menuitem", { name: "Zoom to" }).click();
  await expect.poll(() => canvasImage(page), { timeout: 10_000 }).not.toBe(before);
  // The menu acts on the row; opening it and zooming select nothing. (Read
  // once it has closed: an open menu hides the rest of the page from roles.)
  await expect(wall).toHaveAttribute("aria-selected", "false");

  await row.click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Hide" }).click();
  await expect(wall.getByRole("button", { name: "Show Wall A" })).toBeVisible();
  await row.click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Show" }).click();
  await expect(wall.getByRole("button", { name: "Hide Wall A" })).toBeVisible();

  await row.click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Make transparent" }).click();
  await expect(page.locator("[data-translucent-entities]")).toHaveAttribute("data-translucent-entities", "1");
  await row.click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Make solid" }).click();
  await expect(page.locator("[data-translucent-entities]")).toHaveAttribute("data-translucent-entities", "0");

  await row.click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Isolate" }).click();
  await expect(wall.getByRole("button", { name: "Clear isolation for Wall A" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await row.click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Clear isolation" }).click();
  await expect(wall.getByRole("button", { name: "Isolate Wall A" })).toHaveAttribute("aria-pressed", "false");
});

test("a storey's and a class group's right-click menus act on everything under them", async ({ page }) => {
  await openFacets(page);

  await page.getByRole("button", { name: /^Level 0/ }).click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Hide" }).click();
  await expect(page.getByRole("treeitem", { name: /^Wall A/ }).getByRole("button", { name: "Show Wall A" })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /^Wall B/ }).getByRole("button", { name: "Show Wall B" })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /^Slab A/ }).getByRole("button", { name: "Hide Slab A" })).toBeVisible();

  const slabGroup = page.getByRole("treeitem", { name: /^IfcSlab/ }).first();
  await slabGroup.getByRole("button", { name: /^IfcSlab/ }).click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Make transparent" }).click();
  await expect(page.locator("[data-translucent-entities]")).toHaveAttribute("data-translucent-entities", "1");
});
