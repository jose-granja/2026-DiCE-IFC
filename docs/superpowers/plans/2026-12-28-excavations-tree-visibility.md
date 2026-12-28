# Excavations in the Tree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** List cuts and openings under the element they void; keep cuts hidden by default and see-through when shown.
**Architecture:** The adapter adds `elementVoids` beside `elementParts`. Pure helpers in `hierarchy.ts` keep voids out of select/isolate and in hide/show. A new `excavations` visibility category drives the switch and the ghost mesh.
**Tech Stack:** Next.js 16, React, Zustand, Zod, Vitest, Playwright, @ifc-lite.
**Spec:** `docs/superpowers/specs/2026-12-28-excavations-tree-visibility-design.md`

## Global Constraints
- Leave all work uncommitted (user's instruction); keep the existing edits to `messages/*.json`.
- Every text in `messages/{pt,pt-BR,en,es}.json`. `placedProducts` must not change.

## Review Focus
- A void also contained in a storey: listed once, and left out of the storey's selection (Task 1).
- A project file without `excavations`: opens, with cuts off (Task 2).
- A cut isolated while its switch is off: drawn, see-through (Task 4).
- A host whose only hidden thing is one cut: its eye still reads as shown (Task 3).
- A single void selected in the viewport: the tree opens to it (Task 3).

### Task 1: Voids in the tree data
Files: `fixtures/ifc/earthworks-ifc4x3.ifc`, `lib/ifc/types.ts`, `lib/ifc/ifc-lite-adapter.ts`, `lib/viewer/hierarchy.ts`; tests `lib/ifc/__tests__/element-voids.test.ts`, `lib/viewer/__tests__/hierarchy.test.ts`.
Produces: `SpatialNodeView.elementVoids?: Record<ExpressId, ExpressId[]>`; `elementVoidIds(expressId, parts, voids): number[]`; `subtreeVoidRefs(node, modelId): EntityRef[]`.
- [ ] Failing tests: terrain -> both cuts, wall -> opening; filter facets have no cut or opening; `subtreeRefs` and `topLevelElements` leave a contained void out; the new helpers reach voids of parts.
- [ ] Implement; tests pass.

### Task 2: The Excavations category
Files: `lib/viewer/type-visibility.ts`, `TypeVisibilitySettings.tsx`, `lib/project/manifest.ts`, `messages/*.json`; tests `type-visibility.test.ts`, project tests.
Produces: category `excavations`; `voidCategory(type): "openings" | "excavations" | undefined`; `isSeeThroughType(type): boolean`.
- [ ] Failing tests: off by default; `IfcEarthworksCut` maps to it; a manifest without the key parses to `false`.
- [ ] Implement; tests pass.

### Task 3: Tree rows
File: `SpatialTree.tsx`; test `e2e/earthworks.spec.ts`.
- [ ] Failing e2e: cuts under Terrain; hiding Terrain hides its cuts; a cut's eye turns the switch on; isolating the wall does not draw its opening.
- [ ] Implement; tests pass.

### Task 4: See-through cuts
File: `ViewerCanvas.tsx`; same e2e, through `data-translucent-entities`.
- [ ] Failing e2e: 0 see-through at load, 2 with the switch on, 1 when a cut is isolated with the switch off.
- [ ] Implement; tests pass; document in `AGENTS.md`; run typecheck, lint, unit and tree/project e2e; look at it in the browser.
