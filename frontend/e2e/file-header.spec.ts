import path from "node:path";
import { expect, test } from "@playwright/test";

/**
 * The Models panel's file header popover: every attribute of FILE_DESCRIPTION,
 * FILE_NAME and FILE_SCHEMA, empty ones shown as such.
 *
 * `georeferenced-wall-ifc4.ifc` writes every field, with an empty
 * `authorization`.
 */
const FIXTURE = path.resolve(__dirname, "../fixtures/ifc/georeferenced-wall-ifc4.ifc");

test("shows every attribute of the model's file header in a popover", async ({ page }) => {
  await page.goto("/viewer");
  await page.setInputFiles('input[type="file"]', [FIXTURE]);
  await page.getByRole("tab", { name: "Models", exact: true }).click();

  await page
    .getByRole("button", { name: "File header of georeferenced-wall-ifc4.ifc" })
    .click({ timeout: 60_000 });
  const popover = page.locator("[data-file-header]");
  await expect(popover).toBeVisible();

  await expect(popover.getByRole("region")).toHaveText([/^FILE_DESCRIPTION/, /^FILE_NAME/, /^FILE_SCHEMA/]);
  const field = (name: string) => popover.locator(`[data-header-field="${name}"] dd`);
  await expect(field("description")).toHaveText("ViewDefinition [ReferenceView_V1.2]");
  await expect(field("implementation_level")).toHaveText("2;1");
  await expect(field("name")).toHaveText("georeferenced-wall-ifc4.ifc");
  await expect(field("time_stamp")).toHaveText("2026-01-01T00:00:00");
  await expect(field("author")).toHaveText("DiCE-IFC");
  await expect(field("organization")).toHaveText("UMinho");
  await expect(field("preprocessor_version")).toHaveText("DiCE-IFC fixtures");
  await expect(field("originating_system")).toHaveText("DiCE-IFC");
  await expect(field("authorization")).toHaveText("Not given");
  await expect(field("schema_identifiers")).toHaveText("IFC4");

  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
});
