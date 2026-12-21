"use client";

import { useTranslations } from "next-intl";
import { Box, Eye, EyeOff, Filter, Layers, Shapes, SquareDashed } from "lucide-react";
import { toast } from "sonner";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { sameClassRefs, sameStoreyRefs } from "@/lib/viewer/context-actions";
import { refKey, useViewerStore, type EntityRef } from "@/lib/viewer/store";

export type ViewerContextMenuState = {
  /** Where the pointer was, in viewport pixels. */
  x: number;
  y: number;
  /** The IFC element that was right-clicked, or null for the background. */
  target: EntityRef | null;
} | null;

/**
 * The viewport's right-click menu.
 *
 * A dropdown opened by hand rather than a browser-style context menu, and
 * opened on pointer *up*. A context menu opens when the button goes down on
 * macOS, which would make it impossible to drag with the right button — and
 * that is how the camera pans. Waiting for the release, and for the pointer not
 * to have travelled, lets the same button do both.
 *
 * It acts on what was clicked: the click has already made that element the
 * selection (or kept the selection it was part of), so "Hide selected" means
 * exactly what the user sees highlighted. The background only restores (Show all,
 * Make all solid), even when a selection from an earlier click is still active.
 *
 * See-through elements are not pickable, so a right-click on one reaches what
 * is behind it. That is why "Make all solid" sits beside Show all in both
 * menus while anything is see-through: the element's own "Make solid" can only
 * be reached for a selection that still includes something solid to click.
 */
export function ViewerContextMenu({
  state,
  onClose,
}: {
  state: ViewerContextMenuState;
  onClose: () => void;
}) {
  const t = useTranslations("viewer.contextMenu");
  const models = useViewerStore((s) => s.models);
  const typeByRef = useViewerStore((s) => s.entityTypeByRef);
  const selectionCount = useViewerStore((s) => s.selection.length);
  // Solid again only when every selected element is see-through already; a
  // mixed selection is made see-through, as a click on it would expect.
  const allTranslucent = useViewerStore((s) =>
    s.selection.length > 0 && s.selection.every((ref) => s.translucent.has(refKey(ref))),
  );
  const anyTranslucent = useViewerStore((s) => s.translucent.size > 0);

  if (!state) return null;

  const target = state.target;
  const type = target ? typeByRef.get(refKey(target)) : undefined;
  const tree = models.find((m) => m.summary.id === target?.modelId)?.spatialTree ?? null;
  const floor = target ? sameStoreyRefs(target, tree, typeByRef, (ref) =>
    useViewerStore.getState().isVisible(ref),
  ) : null;

  const hideSelected = () => {
    const { selection, hide, clearSelection } = useViewerStore.getState();
    hide(selection);
    // A hidden element left selected stays highlighted in the tree and properties
    // panel while it is nowhere to be seen.
    clearSelection();
  };

  const isolateSelected = () => {
    const { selection, isolate } = useViewerStore.getState();
    isolate(selection);
  };

  const toggleTranslucent = () => {
    const { selection, setTranslucent } = useViewerStore.getState();
    setTranslucent(selection, !allTranslucent);
  };

  const selectSameClass = () => {
    if (!target) return;
    const store = useViewerStore.getState();
    const refs = sameClassRefs(target, store.entityTypeByRef, store.isVisible);
    store.select(refs, "replace");
    toast.success(t("selectedClass", { count: refs.length, type: type ?? "" }));
  };

  const selectSameFloor = () => {
    if (!floor) return;
    useViewerStore.getState().select(floor.refs, "replace");
    toast.success(t("selectedFloor", { count: floor.refs.length, floor: floor.storeyName }));
  };

  return (
    <DropdownMenu open onOpenChange={(open) => !open && onClose()}>
      <DropdownMenuTrigger asChild>
        {/* The anchor: nothing to see or hit, only a place for the menu to attach. */}
        <span
          aria-hidden
          style={{ position: "fixed", left: state.x, top: state.y, width: 1, height: 1, pointerEvents: "none" }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" data-viewer-context-menu className="min-w-56">
        {target && <>
          {type && <DropdownMenuLabel className="text-xs">{type}</DropdownMenuLabel>}
          <DropdownMenuItem disabled={selectionCount === 0} onSelect={hideSelected}>
            <EyeOff />
            {t("hideSelected")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={selectionCount === 0} onSelect={isolateSelected}>
            <Filter />
            {t("isolateSelected")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={selectionCount === 0} onSelect={toggleTranslucent}>
            {allTranslucent ? <Box /> : <SquareDashed />}
            {allTranslucent ? t("makeSolid") : t("makeTransparent")}
          </DropdownMenuItem>
        </>}
        <DropdownMenuItem onSelect={() => useViewerStore.getState().resetVisibility()}>
          <Eye />
          {t("showAll")}
        </DropdownMenuItem>
        {anyTranslucent && (
          <DropdownMenuItem onSelect={() => useViewerStore.getState().clearTranslucent()}>
            <Box />
            {t("makeAllSolid")}
          </DropdownMenuItem>
        )}
        {target && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!type} onSelect={selectSameClass}>
            <Shapes />
            {type ? t("selectSameClass", { type }) : t("selectSameClassUnknown")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!floor} onSelect={selectSameFloor}>
            <Layers />
            {floor ? t("selectSameFloor") : t("noFloor")}
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default ViewerContextMenu;
