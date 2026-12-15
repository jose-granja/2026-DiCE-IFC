import type { SpatialNodeView } from "@/lib/ifc/types";
import type { EntityRef } from "./store";

export type ElementParts = Readonly<Record<number, readonly number[]>>;

/**
 * Every selectable IFC object represented by a spatial branch.
 *
 * Spatial nodes matter as well as their `elementIds`: an IfcSpace is the node
 * for a room and can also have its own geometry. So do the elements' parts
 * (`elementParts`): a curtain wall draws nothing itself, its plates and members
 * do, and hiding a storey must hide them too. A set removes duplicates from
 * exporters that repeat an occurrence at more than one hierarchy level.
 *
 * The clicked node's own ref is moved to the end, after every descendant.
 * The property panel reads the *last* selected ref (`selection.at(-1)`), so
 * clicking a storey or a building in the tree must leave that node's own ref
 * last — otherwise the panel shows whatever descendant traversal happened to
 * visit last, not the storey/building the user actually clicked.
 */
export function subtreeRefs(
  node: SpatialNodeView,
  modelId: string,
): EntityRef[] {
  const ids = new Set<number>();

  const addParts = (expressId: number, parts: ElementParts) => {
    for (const part of parts[expressId] ?? []) {
      if (ids.has(part)) continue;
      ids.add(part);
      addParts(part, parts);
    }
  };

  const visit = (current: SpatialNodeView) => {
    if (current.expressId > 0) ids.add(current.expressId);
    const parts = current.elementParts ?? {};
    for (const expressId of current.elementIds) {
      ids.add(expressId);
      addParts(expressId, parts);
    }
    for (const child of current.children) visit(child);
  };

  visit(node);

  if (node.expressId > 0 && ids.delete(node.expressId)) {
    ids.add(node.expressId);
  }

  return [...ids].map((expressId) => ({ modelId, expressId }));
}

/**
 * An element and all its parts, at any depth, with the element itself last —
 * the same rule as `subtreeRefs`, so clicking a curtain wall in the tree
 * selects its panels and still shows the curtain wall in the property panel.
 * Cycle-guarded against a malformed file.
 */
export function elementSubtreeIds(expressId: number, parts: ElementParts): number[] {
  const ids = new Set<number>([expressId]);
  const out: number[] = [];
  const visit = (id: number) => {
    for (const part of parts[id] ?? []) {
      if (ids.has(part)) continue;
      ids.add(part);
      out.push(part);
      visit(part);
    }
  };
  visit(expressId);
  out.push(expressId);
  return out;
}

/**
 * The elements a node lists at its own level: `elementIds` without any that
 * is also a part of another element there. Parts are shown under their whole,
 * so an exporter that contains a curtain wall's plates in the storey as well
 * does not list each plate twice.
 */
export function topLevelElements(node: SpatialNodeView): number[] {
  const parts = node.elementParts;
  if (!parts) return node.elementIds;
  const isPart = new Set<number>();
  for (const list of Object.values(parts)) for (const id of list) isPart.add(id);
  return node.elementIds.filter((id) => !isPart.has(id));
}
