# Excavations in the tree, and off by default

Status: approved and built. Date: 2026-12-28.
Covers requests 1 and 2 of the earthworks request. The time bar (request 3) gets its own design.

## Why

A colleague is modelling earthworks in IFC 4.3. `IfcEarthworksCut` solids are drawn over the
excavated terrain and hide it, and they are missing from the spatial tree, so they cannot be
found, hidden or isolated there. The file is right: like an opening, a cut is tied to its
terrain only by `IfcRelVoidsElement`.

## What the user gets

```
Site
└─ IfcGeographicElement (1)
   └─ Terrain                    [eye] [isolate]
      ├─ Cut A  IfcEarthworksCut [eye] [isolate]
      └─ Cut B  IfcEarthworksCut [eye] [isolate]
```

1. Cuts and openings are listed under the element they void: terrain, walls, slabs, and
   parts of an assembly.
2. The Visibility menu has a new **Excavations** switch, off by default. On, cuts are drawn
   see-through, in orange (added while building: in the ground's own colour they could not be
   made out). A lens or comparison colour still wins. Openings keep their own switch, off by default, and their present look.

## Behaviour

| Action | Result |
|---|---|
| Click a cut's row | Selects it and shows its properties, even while it is not drawn |
| Eye on a cut or opening whose switch is off | Reads as hidden. Clicking turns the class's switch on and clears that element's own hidden flag. The tooltip names the switch |
| Eye on a cut or opening whose switch is on | Hides or shows that one element, as on any row |
| Isolate a cut or opening | Shows it alone, whatever the switch says, as isolation does today |
| Click or isolate the terrain or a wall | The element and its parts only, exactly as now. Its voids are not included |
| Hide the terrain or a wall | Hides its voids too, and Show brings them back. A void hidden on its own does not make its host's eye read as hidden |
| Hide or isolate a site or storey | The same two rules, for every element in it |
| Excavations on, a filter ticked | Cuts follow the filter panel, which does not list them (see Non-goals) |

Cuts are see-through in isolation as well, so they never cover the ground they open.
See-through elements cannot be clicked in the 3D view, which is the viewer's existing rule:
the click reaches the terrain behind. Cuts are picked from the tree.

## Approaches

- **A. A separate list of voids beside the parts (chosen).** Tree nodes gain `elementVoids`,
  host id to void ids. Each action decides whether voids take part.
- **B. Add voids to `elementParts`.** Least code, but selecting or isolating a wall would
  include its voids. Isolation overrides the Visibility switches, so the void solids would
  appear over the wall.
- **C. Add voids to the "placed" element list.** Would also put them in the filter panel, but
  that list feeds quantities, lenses, element selection and model comparison, whose results
  would change.

## Changes

- `lib/ifc/types.ts`, `lib/ifc/ifc-lite-adapter.ts`: `elementVoids` on `SpatialNodeView`, read
  from `RelationshipType.VoidsElement` for contained elements and their parts.
  `placedProducts` is not touched.
- `lib/viewer/hierarchy.ts`: helpers for a row's voids. A void that a file also contains
  directly in a spatial element is listed once, under its host.
- `SpatialTree.tsx`: void rows, and separate element lists for select/isolate and for hide/show.
- `lib/viewer/type-visibility.ts`: category `excavations` (`IFCEARTHWORKSCUT`), default off.
  `TypeVisibilitySettings.tsx` gets its icon.
- `ViewerCanvas.tsx`: cuts count as translucent, through the existing ghost mesh.
- `lib/project/manifest.ts`: `excavations` defaults to `false`. Without the default, project
  files saved before this change would be rejected.
- `messages/{pt,pt-BR,en,es}.json`: new texts.
- `AGENTS.md`: the rule that voids are not parts, and why.

## Non-goals

- Any time bar, task reading or per-step terrain.
- Cuts or openings in the filter panel, quantities, lenses or comparison.
- Moving doors and windows under their openings. They stay where they are contained.
- Listing a cut that has no `IfcRelVoidsElement` and no container.

## Checks

- New fixture `fixtures/ifc/earthworks-ifc4x3.ifc`: terrain, two cuts, one fill, and a wall
  with an opening.
- Unit: voids land under the right host; the placed list is unchanged; select/isolate exclude
  voids and hide includes them; the new category is off by default; an old project file opens.
- End to end: cuts are in the tree and not drawn at load; the switch draws them see-through;
  a cut's eye turns the switch on; isolating the wall does not draw its opening.
- By eye, on the colleague's model: whether the standard see-through strength (16%) is
  readable on terrain, and whether cut faces flicker where they touch the excavated ground.
