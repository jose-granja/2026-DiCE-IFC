"use client";

/**
 * Applies a model comparison to the viewport, whichever tab is open.
 *
 * Always mounted, like `LensSync`: a comparison is a way of looking at two
 * models and stays on while another panel is used. It also ends the
 * comparison when either model is closed — a result naming elements of a
 * model that is gone would colour nothing and list rows that open nothing.
 */

import { useEffect, useMemo, useRef } from "react";

import { useCompareStore } from "@/lib/compare/store";
import { comparisonView } from "@/lib/compare/view";
import { useViewerStore } from "@/lib/viewer/store";

export function CompareSync() {
  const result = useCompareStore((s) => s.result);
  const shown = useCompareStore((s) => s.shown);
  const models = useViewerStore((s) => s.models);

  const view = useMemo(
    () => (result ? comparisonView(result.comparison, result.baseModelId, result.headModelId, shown) : null),
    [result, shown],
  );

  useEffect(() => {
    useViewerStore.getState().setCompareView(view);
  }, [view]);

  useEffect(() => () => useViewerStore.getState().setCompareView(null), []);

  // Forget what belonged to a model once it is closed.
  const known = useRef<Set<string>>(new Set());
  useEffect(() => {
    const now = new Set(models.map((model) => model.summary.id));
    for (const id of known.current) {
      if (!now.has(id)) useCompareStore.getState().forgetModel(id);
    }
    known.current = now;
  }, [models]);

  return null;
}

export default CompareSync;
