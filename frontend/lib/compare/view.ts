/**
 * What a model comparison draws: which elements of the two revisions are
 * shown, in what colour, and which are ghosts.
 *
 * Pure, so it is tested without a renderer. The rule, as on ifclite.com:
 * every element that exists in the newer model (head) is drawn from it —
 * added in green, modified in amber, unchanged as a ghost — and of the older
 * model (base) only what was deleted is drawn, in red. A matched element is
 * therefore never drawn twice on top of itself.
 */

import type { ComparisonEntry, ComparisonState, ModelComparison } from "@/lib/ifc/types";

/**
 * Viewport colours, chosen to stay apart under the common colour-vision
 * deficiencies (blue-green, orange, magenta rather than green/amber/red), and
 * never the only channel: every list row names its state in words too.
 */
export const COMPARISON_COLOURS: Record<Exclude<ComparisonState, "unchanged">, string> = {
  added: "#1fa37a",
  modified: "#e8a317",
  deleted: "#d9467a",
};

export type ComparisonView = {
  colours: Map<string, string>;
  translucent: Set<string>;
  hidden: Set<string>;
  /** The base model: of it, only `baseShown` is drawn. */
  baseModelId: string;
  baseShown: Set<string>;
};

export type ShownStates = Record<ComparisonState, boolean>;

export const ALL_SHOWN: ShownStates = { added: true, deleted: true, modified: true, unchanged: true };

const key = (modelId: string, expressId: number) => `${modelId}#${expressId}`;

export function comparisonView(
  comparison: Pick<ModelComparison, "entries">,
  baseModelId: string,
  headModelId: string,
  shown: ShownStates = ALL_SHOWN,
): ComparisonView {
  const view: ComparisonView = {
    colours: new Map(),
    translucent: new Set(),
    hidden: new Set(),
    baseModelId,
    baseShown: new Set(),
  };
  for (const entry of comparison.entries) {
    if (entry.state === "deleted") {
      if (entry.baseExpressId === undefined || !shown.deleted) continue;
      const ref = key(baseModelId, entry.baseExpressId);
      view.baseShown.add(ref);
      view.colours.set(ref, COMPARISON_COLOURS.deleted);
      continue;
    }
    if (entry.headExpressId === undefined) continue;
    const ref = key(headModelId, entry.headExpressId);
    if (!shown[entry.state]) {
      view.hidden.add(ref);
    } else if (entry.state === "unchanged") {
      view.translucent.add(ref);
    } else {
      view.colours.set(ref, COMPARISON_COLOURS[entry.state]);
    }
  }
  return view;
}

/** The element a row of the results stands for, in the model that draws it. */
export function entryRef(
  entry: ComparisonEntry,
  baseModelId: string,
  headModelId: string,
): { modelId: string; expressId: number } | null {
  if (entry.headExpressId !== undefined) return { modelId: headModelId, expressId: entry.headExpressId };
  if (entry.baseExpressId !== undefined) return { modelId: baseModelId, expressId: entry.baseExpressId };
  return null;
}
